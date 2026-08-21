import type { Agent } from '@cloudpilot/kernel';
import { ConflictError, NotFoundError, err, ok, type CloudPilotError } from '@cloudpilot/shared';
import type { PluginId, Result } from '@cloudpilot/types';

export interface RegisteredAgent {
  readonly pluginId: PluginId;
  readonly agent: Agent;
}

/**
 * The catalogue of available agents.
 *
 * Every runtime — local, CLI, REST, MCP, AgentCore — resolves through this one
 * registry. That is what makes "the same agent, five ways to run it" true
 * rather than five parallel wirings that drift.
 */
export class AgentRegistry {
  readonly #agents = new Map<string, RegisteredAgent>();

  public get size(): number {
    return this.#agents.size;
  }

  /**
   * Registers an agent.
   *
   * A duplicate id fails rather than overwriting: agent ids appear in audit
   * records and metric dimensions, and letting a later plugin shadow an earlier
   * one would misattribute both.
   */
  public register(pluginId: PluginId, agent: Agent): Result<void, CloudPilotError> {
    const existing = this.#agents.get(agent.id);

    if (existing !== undefined) {
      return err(
        new ConflictError('An agent with this id is already registered', {
          context: {
            agent: agent.id,
            existingPlugin: existing.pluginId,
            attemptedPlugin: pluginId,
          },
        }),
      );
    }

    this.#agents.set(agent.id, { pluginId, agent });
    return ok(undefined);
  }

  public registerAll(pluginId: PluginId, agents: readonly Agent[]): Result<void, CloudPilotError> {
    for (const agent of agents) {
      const result = this.register(pluginId, agent);
      if (!result.ok) return result;
    }
    return ok(undefined);
  }

  public get(id: string): Result<RegisteredAgent, CloudPilotError> {
    const found = this.#agents.get(id);

    if (found === undefined) {
      return err(
        new NotFoundError('Unknown agent', {
          context: { agent: id, available: [...this.#agents.keys()].sort() },
        }),
      );
    }

    return ok(found);
  }

  public has(id: string): boolean {
    return this.#agents.has(id);
  }

  public all(): readonly RegisteredAgent[] {
    return [...this.#agents.values()];
  }

  /** Agents advertising a capability, for routing between them later. */
  public withCapability(capabilityId: string): readonly RegisteredAgent[] {
    return this.all().filter((entry) => entry.agent.capabilities.includes(capabilityId));
  }
}
