import { ValidationError, err, ok, type CloudPilotError } from '@cloudpilot/shared';
import type { ModelAlias, Result } from '@cloudpilot/types';
import { parse as parseYaml } from 'yaml';

import { promptFrontmatterSchema, type PromptMetadata } from './metadata.js';
import { Prompt } from './prompt.js';

/**
 * Parses a prompt file: YAML frontmatter followed by a Markdown body.
 *
 * Pure — no filesystem, no bundler. That is what lets the same parser serve the
 * Node loader, a build-time codegen step and an inline test fixture, so a prompt
 * behaves identically wherever it was loaded from.
 *
 * ```markdown
 * ---
 * id: finops.weekly-cost-summary
 * version: 2
 * model: { alias: reasoning, temperature: 0.2 }
 * variables:
 *   - { name: reportMarkdown, type: string, required: true }
 * ---
 *
 * ## System
 * You are a FinOps analyst.
 *
 * ## User
 * Analyse {{reportMarkdown}}.
 * ```
 */

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/** Section headings that split the body. Case-insensitive, `##` or `#`. */
const SYSTEM_HEADING = /^#{1,2}\s+system\s*$/im;
const USER_HEADING = /^#{1,2}\s+user\s*$/im;

export function parsePrompt(source: string, origin?: string): Result<Prompt, CloudPilotError> {
  const match = FRONTMATTER.exec(source.trim());

  if (match === null) {
    return err(
      new ValidationError('Prompt file has no YAML frontmatter block', {
        context: {
          ...(origin === undefined ? {} : { origin }),
          hint: 'expected a leading --- block',
        },
      }),
    );
  }

  const [, frontmatterText = '', bodyText = ''] = match;

  let rawFrontmatter: unknown;
  try {
    rawFrontmatter = parseYaml(frontmatterText);
  } catch (cause: unknown) {
    return err(
      new ValidationError('Prompt frontmatter is not valid YAML', {
        cause,
        context: { ...(origin === undefined ? {} : { origin }) },
      }),
    );
  }

  const parsed = promptFrontmatterSchema.safeParse(rawFrontmatter);
  if (!parsed.success) {
    return err(
      new ValidationError('Prompt frontmatter failed validation', {
        context: {
          ...(origin === undefined ? {} : { origin }),
          issues: parsed.error.issues.map(
            (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
          ),
        },
      }),
    );
  }

  const body = splitBody(bodyText);
  if (!body.ok) {
    return err(
      new ValidationError(body.error, {
        context: { ...(origin === undefined ? {} : { origin }), prompt: parsed.data.id },
      }),
    );
  }

  const metadata: PromptMetadata = {
    id: parsed.data.id,
    version: parsed.data.version,
    description: parsed.data.description,
    model: {
      alias: parsed.data.model.alias as ModelAlias,
      ...(parsed.data.model.temperature === undefined
        ? {}
        : { temperature: parsed.data.model.temperature }),
      ...(parsed.data.model.maxTokens === undefined
        ? {}
        : { maxTokens: parsed.data.model.maxTokens }),
      ...(parsed.data.model.stopSequences === undefined
        ? {}
        : { stopSequences: parsed.data.model.stopSequences }),
    },
    compatibility: {
      // Branded aliases: the schema validated these as strings, and branding
      // records that validation rather than performing it.
      supportedModels: parsed.data.compatibility
        .supportedModels as unknown as readonly ModelAlias[],
      incompatibleModels: parsed.data.compatibility
        .incompatibleModels as unknown as readonly ModelAlias[],
      requiresToolUse: parsed.data.compatibility.requiresToolUse,
      requiresStructuredOutput: parsed.data.compatibility.requiresStructuredOutput,
      ...(parsed.data.compatibility.minContextTokens === undefined
        ? {}
        : { minContextTokens: parsed.data.compatibility.minContextTokens }),
    },
    variables: parsed.data.variables.map((variable) => ({
      name: variable.name,
      type: variable.type,
      required: variable.required,
      ...(variable.description === undefined ? {} : { description: variable.description }),
      ...(variable.default === undefined ? {} : { default: variable.default }),
    })),
    tags: parsed.data.tags,
    ...(parsed.data.deprecated === undefined ? {} : { deprecated: parsed.data.deprecated }),
  };

  return ok(new Prompt(metadata, body.value));
}

interface Body {
  system?: string;
  user: string;
}

/**
 * Splits the Markdown body into system and user sections.
 *
 * A body with no `## User` heading is treated entirely as the user message —
 * the common case for a simple prompt, and forcing ceremony on it would make
 * the format tedious for no gain.
 */
function splitBody(body: string): { ok: true; value: Body } | { ok: false; error: string } {
  const trimmed = body.trim();

  if (trimmed.length === 0) {
    return { ok: false, error: 'Prompt body is empty' };
  }

  const userMatch = USER_HEADING.exec(trimmed);
  if (userMatch === null) {
    if (SYSTEM_HEADING.test(trimmed)) {
      // A system section with no user section would send the model instructions
      // and nothing to act on.
      return { ok: false, error: 'Prompt declares a System section but no User section' };
    }
    return { ok: true, value: { user: trimmed } };
  }

  const userStart = userMatch.index + userMatch[0].length;
  const user = trimmed.slice(userStart).trim();

  if (user.length === 0) {
    return { ok: false, error: 'Prompt User section is empty' };
  }

  const beforeUser = trimmed.slice(0, userMatch.index);
  const systemMatch = SYSTEM_HEADING.exec(beforeUser);

  if (systemMatch === null) {
    return { ok: true, value: { user } };
  }

  const system = beforeUser.slice(systemMatch.index + systemMatch[0].length).trim();
  if (system.length === 0) {
    return { ok: false, error: 'Prompt System section is empty' };
  }

  return { ok: true, value: { system, user } };
}
