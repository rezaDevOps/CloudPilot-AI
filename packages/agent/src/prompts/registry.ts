import { ConflictError, NotFoundError, err, ok, type CloudPilotError } from '@cloudpilot/shared';
import type { Result } from '@cloudpilot/types';

import type { PromptDescriptor } from './metadata.js';
import { parsePrompt } from './parser.js';
import type { Prompt } from './prompt.js';

/** A prompt source keyed by an origin useful in error messages. */
export type PromptSources = Readonly<Record<string, string>>;

/**
 * A versioned prompt catalogue.
 *
 * Prompts are addressed by `(id, version)` and versions are retained rather
 * than replaced. Keeping old versions loadable is what makes a prompt rollback
 * a configuration change rather than a redeploy — which matters because a
 * prompt regression is often only visible in output quality, days later.
 */
export class PromptRegistry {
  /** id → version → prompt */
  readonly #prompts = new Map<string, Map<number, Prompt>>();

  public get size(): number {
    return [...this.#prompts.values()].reduce((total, versions) => total + versions.size, 0);
  }

  /**
   * Builds a registry from raw prompt sources.
   *
   * Fails on the first invalid prompt rather than skipping it. A prompt that
   * silently failed to load would surface later as a missing-prompt error at
   * the moment an agent needed it, which is both harder to diagnose and worse
   * timed.
   */
  public static fromSources(sources: PromptSources): Result<PromptRegistry, CloudPilotError> {
    const registry = new PromptRegistry();

    for (const [origin, source] of Object.entries(sources)) {
      const parsed = parsePrompt(source, origin);
      if (!parsed.ok) return parsed;

      const registered = registry.register(parsed.value);
      if (!registered.ok) return registered;
    }

    return ok(registry);
  }

  /**
   * Registers a prompt.
   *
   * Re-registering the same `(id, version)` fails. Two files claiming one
   * version means one of them is not what anyone thinks is running, and
   * last-write-wins would make which one arbitrary.
   */
  public register(prompt: Prompt): Result<void, CloudPilotError> {
    const versions = this.#prompts.get(prompt.id) ?? new Map<number, Prompt>();

    if (versions.has(prompt.version)) {
      return err(
        new ConflictError('A prompt with this id and version is already registered', {
          context: { prompt: prompt.id, version: prompt.version },
        }),
      );
    }

    versions.set(prompt.version, prompt);
    this.#prompts.set(prompt.id, versions);
    return ok(undefined);
  }

  /**
   * Resolves an exact version.
   *
   * Call sites pin a version deliberately: a prompt change is a behaviour
   * change, and an agent silently picking up a new one would make an incident
   * impossible to attribute.
   */
  public get(id: string, version: number): Result<Prompt, CloudPilotError> {
    const prompt = this.#prompts.get(id)?.get(version);

    if (prompt === undefined) {
      const available = [...(this.#prompts.get(id)?.keys() ?? [])].sort((a, b) => a - b);

      return err(
        new NotFoundError('No such prompt version', {
          context: { prompt: id, version, availableVersions: available },
        }),
      );
    }

    return ok(prompt);
  }

  /**
   * Resolves the highest version.
   *
   * For tooling — evaluation harnesses, documentation, a prompt browser. Agents
   * should pin, and `get` is what they use.
   */
  public latest(id: string): Result<Prompt, CloudPilotError> {
    const versions = this.#prompts.get(id);

    if (versions === undefined || versions.size === 0) {
      return err(new NotFoundError('No such prompt', { context: { prompt: id } }));
    }

    const highest = Math.max(...versions.keys());
    // `highest` came from this map's own keys, so the lookup cannot miss.
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- key is known present
    return ok(versions.get(highest)!);
  }

  public versionsOf(id: string): readonly number[] {
    return [...(this.#prompts.get(id)?.keys() ?? [])].sort((a, b) => a - b);
  }

  /** Every prompt version, for listing and documentation. */
  public list(): readonly PromptDescriptor[] {
    return [...this.#prompts.values()]
      .flatMap((versions) => [...versions.values()])
      .map((prompt) => prompt.descriptor())
      .sort((a, b) => a.id.localeCompare(b.id) || a.version - b.version);
  }

  /**
   * Prompts scoped to one plugin.
   *
   * Prompt ids are namespaced by plugin, so this is how a plugin's context is
   * given a view of only its own prompts.
   */
  public scopedTo(namespace: string): PromptRegistry {
    const scoped = new PromptRegistry();

    for (const [id, versions] of this.#prompts) {
      if (id !== namespace && !id.startsWith(`${namespace}.`)) continue;
      for (const prompt of versions.values()) void scoped.register(prompt);
    }

    return scoped;
  }
}
