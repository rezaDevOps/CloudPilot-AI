import type { JsonValue, ModelAlias } from '@cloudpilot/types';
import { z } from 'zod';

/**
 * Prompt metadata.
 *
 * A prompt is a versioned asset, not a string. It changes model behaviour as
 * surely as code does, so it carries the same apparatus code carries: an
 * identity, a version, a declared interface, and a statement of what it needs
 * from the model running it.
 *
 * The frontmatter is the *contract*; the Markdown body is the implementation.
 */

/** Declared types for a prompt variable. Deliberately small — a prompt is text. */
export const PROMPT_VARIABLE_TYPES = ['string', 'number', 'boolean', 'json'] as const;

export type PromptVariableType = (typeof PROMPT_VARIABLE_TYPES)[number];

export interface PromptVariable {
  readonly name: string;
  readonly type: PromptVariableType;
  readonly required: boolean;
  readonly description?: string;
  /** Used when the variable is absent and not required. */
  readonly default?: JsonValue;
}

/**
 * What a prompt needs from whatever model runs it.
 *
 * Checked *before* invocation, so a prompt written for a reasoning model is not
 * silently sent to a small one — which fails in the worst possible way: a
 * plausible answer that is wrong.
 */
export interface ModelCompatibility {
  /** Aliases this prompt is known to work with. Empty means "no restriction". */
  readonly supportedModels: readonly ModelAlias[];
  /** Aliases known to produce bad results. Checked before `supportedModels`. */
  readonly incompatibleModels: readonly ModelAlias[];
  /** The prompt instructs the model to call tools; a model without tool use cannot honour it. */
  readonly requiresToolUse: boolean;
  /** The prompt asks for JSON; a model without structured output cannot honour it. */
  readonly requiresStructuredOutput: boolean;
  /** Minimum usable context window, in tokens. */
  readonly minContextTokens?: number;
}

/** Inference settings the prompt was authored and evaluated against. */
export interface PromptModelSettings {
  readonly alias: ModelAlias;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly stopSequences?: readonly string[];
}

export interface PromptMetadata {
  /** Namespaced and stable: `finops.weekly-cost-summary`. */
  readonly id: string;
  /**
   * Monotonic integer, not semver.
   *
   * Prompt changes are not meaningfully "patch" or "minor" — any wording change
   * can shift behaviour — so a single incrementing number is honest where a
   * semver triple would invite false precision about compatibility.
   */
  readonly version: number;
  readonly description: string;
  readonly model: PromptModelSettings;
  readonly compatibility: ModelCompatibility;
  readonly variables: readonly PromptVariable[];
  /** Free-form labels for discovery and evaluation grouping. */
  readonly tags: readonly string[];
  /** Set when a newer version supersedes this one; still loadable for rollback. */
  readonly deprecated?: string;
}

// ── Schemas ────────────────────────────────────────────────────────────────

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

const promptVariableSchema = z.object({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Variable names must be identifier-like'),
  type: z.enum(PROMPT_VARIABLE_TYPES),
  required: z.boolean().default(true),
  description: z.string().optional(),
  default: jsonValueSchema.optional(),
});

const modelSettingsSchema = z.object({
  // A logical alias, never a vendor model id — the same rule that keeps
  // `LLMPort` provider-agnostic applies to prompts, which would otherwise
  // become the place vendor ids leak back in.
  alias: z.string().min(1),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  stopSequences: z.array(z.string()).optional(),
});

const compatibilitySchema = z.object({
  supportedModels: z.array(z.string()).default([]),
  incompatibleModels: z.array(z.string()).default([]),
  requiresToolUse: z.boolean().default(false),
  requiresStructuredOutput: z.boolean().default(false),
  minContextTokens: z.number().int().positive().optional(),
});

export const promptFrontmatterSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/, 'Prompt ids are lowercase and dot/dash separated'),
  version: z.number().int().positive(),
  description: z.string().min(1),
  model: modelSettingsSchema,
  compatibility: compatibilitySchema.default({}),
  variables: z.array(promptVariableSchema).default([]),
  tags: z.array(z.string()).default([]),
  deprecated: z.string().optional(),
});

export type PromptFrontmatter = z.infer<typeof promptFrontmatterSchema>;

/** A prompt's public description, without its body. Safe to list and log. */
export interface PromptDescriptor {
  readonly id: string;
  readonly version: number;
  readonly description: string;
  readonly model: ModelAlias;
  readonly tags: readonly string[];
  readonly deprecated?: string;
}
