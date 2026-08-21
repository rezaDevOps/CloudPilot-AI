import { ValidationError, err, ok, type CloudPilotError } from '@cloudpilot/shared';
import type { JsonValue, ModelAlias, Result } from '@cloudpilot/types';

import type { PromptDescriptor, PromptMetadata, PromptVariable } from './metadata.js';

/** Values supplied at render time, keyed by declared variable name. */
export type PromptVariables = Readonly<Record<string, JsonValue>>;

/** A prompt rendered and ready to become an `LLMRequest`. */
export interface RenderedPrompt {
  readonly promptId: string;
  readonly promptVersion: number;
  readonly system?: string;
  readonly user: string;
  readonly model: ModelAlias;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly stopSequences?: readonly string[];
}

/** What a model can do, for compatibility checking. */
export interface ModelCapabilities {
  readonly alias: ModelAlias;
  readonly supportsToolUse: boolean;
  readonly supportsStructuredOutput: boolean;
  readonly contextTokens: number;
}

/** `{{ variableName }}` — whitespace tolerated, identifiers only. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/**
 * A parsed, versioned prompt.
 *
 * Immutable. Rendering never mutates it, so one prompt is safely shared across
 * concurrent agent invocations.
 */
export class Prompt {
  readonly #metadata: PromptMetadata;
  readonly #system: string | undefined;
  readonly #user: string;

  public constructor(metadata: PromptMetadata, body: { system?: string; user: string }) {
    this.#metadata = metadata;
    this.#system = body.system;
    this.#user = body.user;
  }

  public get metadata(): PromptMetadata {
    return this.#metadata;
  }

  public get id(): string {
    return this.#metadata.id;
  }

  public get version(): number {
    return this.#metadata.version;
  }

  public descriptor(): PromptDescriptor {
    return {
      id: this.#metadata.id,
      version: this.#metadata.version,
      description: this.#metadata.description,
      model: this.#metadata.model.alias,
      tags: this.#metadata.tags,
      ...(this.#metadata.deprecated === undefined ? {} : { deprecated: this.#metadata.deprecated }),
    };
  }

  /**
   * Renders the prompt, validating the supplied variables first.
   *
   * Four checks, each catching a distinct failure that would otherwise reach a
   * model as a malformed prompt and come back as a confidently wrong answer:
   *
   * 1. **Missing required variables** — the obvious one.
   * 2. **Unknown variables** — almost always a typo at the call site. Silently
   *    ignoring `reportMarkdwn` would leave `{{reportMarkdown}}` unfilled.
   * 3. **Type mismatches** — a number where prose was expected changes meaning.
   * 4. **Unfilled placeholders after substitution** — the backstop. A body
   *    referencing a variable the frontmatter never declared would slip past
   *    every check above, and `{{periodLabel}}` reaching a model as literal text
   *    is the single most common prompt bug.
   */
  public render(variables: PromptVariables = {}): Result<RenderedPrompt, CloudPilotError> {
    const resolved = this.#resolveVariables(variables);
    if (!resolved.ok) return resolved;

    const user = substitute(this.#user, resolved.value);
    const system =
      this.#system === undefined ? undefined : substitute(this.#system, resolved.value);

    const unfilled = [...findPlaceholders(user), ...findPlaceholders(system ?? '')];
    if (unfilled.length > 0) {
      return err(
        new ValidationError('Prompt body references variables it does not declare', {
          context: {
            prompt: this.#metadata.id,
            version: this.#metadata.version,
            unfilled: [...new Set(unfilled)],
          },
        }),
      );
    }

    const { model } = this.#metadata;

    return ok({
      promptId: this.#metadata.id,
      promptVersion: this.#metadata.version,
      ...(system === undefined ? {} : { system }),
      user,
      model: model.alias,
      ...(model.temperature === undefined ? {} : { temperature: model.temperature }),
      ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
      ...(model.stopSequences === undefined ? {} : { stopSequences: model.stopSequences }),
    });
  }

  /**
   * Checks a model against this prompt's stated requirements.
   *
   * Run before invocation. A prompt that instructs the model to call tools, sent
   * to a model that cannot, does not error — it produces prose describing the
   * tool call it would have made, which an agent will happily treat as an answer.
   */
  public checkCompatibility(capabilities: ModelCapabilities): Result<void, CloudPilotError> {
    const { compatibility } = this.#metadata;
    const problems: string[] = [];

    // Checked first: an explicit exclusion outranks a permissive allow-list.
    if (compatibility.incompatibleModels.includes(capabilities.alias)) {
      problems.push(`model '${capabilities.alias}' is listed as incompatible`);
    } else if (
      compatibility.supportedModels.length > 0 &&
      !compatibility.supportedModels.includes(capabilities.alias)
    ) {
      problems.push(
        `model '${capabilities.alias}' is not in the supported list [${compatibility.supportedModels.join(', ')}]`,
      );
    }

    if (compatibility.requiresToolUse && !capabilities.supportsToolUse) {
      problems.push('prompt requires tool use, which this model does not support');
    }

    if (compatibility.requiresStructuredOutput && !capabilities.supportsStructuredOutput) {
      problems.push('prompt requires structured output, which this model does not support');
    }

    if (
      compatibility.minContextTokens !== undefined &&
      capabilities.contextTokens < compatibility.minContextTokens
    ) {
      problems.push(
        `prompt needs ${String(compatibility.minContextTokens)} context tokens, model offers ${String(capabilities.contextTokens)}`,
      );
    }

    if (problems.length > 0) {
      return err(
        new ValidationError('Prompt is not compatible with the selected model', {
          context: {
            prompt: this.#metadata.id,
            version: this.#metadata.version,
            model: capabilities.alias,
            problems,
          },
        }),
      );
    }

    return ok(undefined);
  }

  #resolveVariables(supplied: PromptVariables): Result<PromptVariables, CloudPilotError> {
    const declared = new Map(this.#metadata.variables.map((variable) => [variable.name, variable]));
    const problems: string[] = [];
    const resolved: Record<string, JsonValue> = {};

    for (const name of Object.keys(supplied)) {
      if (!declared.has(name)) {
        // Almost always a typo. Ignoring it would leave a placeholder unfilled
        // and produce a subtly wrong prompt rather than a loud failure.
        problems.push(`unknown variable '${name}'`);
      }
    }

    for (const variable of declared.values()) {
      const value = supplied[variable.name];

      if (value === undefined) {
        if (variable.default !== undefined) {
          resolved[variable.name] = variable.default;
          continue;
        }
        if (variable.required) {
          problems.push(`missing required variable '${variable.name}'`);
        }
        continue;
      }

      const typeProblem = checkType(variable, value);
      if (typeProblem !== undefined) {
        problems.push(typeProblem);
        continue;
      }

      resolved[variable.name] = value;
    }

    if (problems.length > 0) {
      return err(
        new ValidationError('Prompt variables failed validation', {
          context: { prompt: this.#metadata.id, version: this.#metadata.version, problems },
        }),
      );
    }

    return ok(resolved);
  }
}

function checkType(variable: PromptVariable, value: JsonValue): string | undefined {
  const actual = typeof value;

  switch (variable.type) {
    case 'string':
      return actual === 'string'
        ? undefined
        : `variable '${variable.name}' expects string, received ${actual}`;
    case 'number':
      return actual === 'number'
        ? undefined
        : `variable '${variable.name}' expects number, received ${actual}`;
    case 'boolean':
      return actual === 'boolean'
        ? undefined
        : `variable '${variable.name}' expects boolean, received ${actual}`;
    case 'json':
      // Any JSON-safe value is acceptable; the type exists so a prompt can
      // declare "this is structured data" rather than pretending it is prose.
      return undefined;
  }
}

function substitute(template: string, variables: PromptVariables): string {
  return template.replaceAll(PLACEHOLDER, (match, name: string) => {
    const value = variables[name];
    if (value === undefined) return match;

    // Objects and arrays are pretty-printed: a model reads indented JSON far
    // more reliably than a single-line dump.
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  });
}

function findPlaceholders(text: string): readonly string[] {
  return [...text.matchAll(PLACEHOLDER)].map((match) => match[1] ?? '');
}
