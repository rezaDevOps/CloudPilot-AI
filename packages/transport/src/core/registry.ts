import type { OperationDefinition, TransportKind } from '@cloudpilot/kernel';
import { ConflictError, NotFoundError, err, ok, type CloudPilotError } from '@cloudpilot/shared';
import type { OperationId, PluginId, Result } from '@cloudpilot/types';

/** An operation together with the plugin that contributed it. */
export interface RegisteredOperation {
  readonly pluginId: PluginId;
  readonly operation: OperationDefinition;
}

/**
 * The single index of every callable operation.
 *
 * All three transport adapters read from here rather than each holding their
 * own list, which is what guarantees REST, MCP and CLI expose the *same*
 * operation with the same schemas — the property that makes "one definition,
 * many transports" true rather than merely intended.
 */
export class OperationRegistry {
  readonly #operations = new Map<OperationId, RegisteredOperation>();

  public get size(): number {
    return this.#operations.size;
  }

  /**
   * Registers one operation.
   *
   * A duplicate id fails rather than overwriting. Operation ids appear in
   * audit records, metric dimensions and schedule definitions, so letting a
   * later plugin silently shadow an earlier one's id would misattribute all
   * three — and would let a capability capture calls intended for another.
   */
  public register(
    pluginId: PluginId,
    operation: OperationDefinition,
  ): Result<void, CloudPilotError> {
    const existing = this.#operations.get(operation.id);

    if (existing !== undefined) {
      return err(
        new ConflictError('An operation with this id is already registered', {
          context: {
            operation: operation.id,
            existingPlugin: existing.pluginId,
            attemptedPlugin: pluginId,
          },
        }),
      );
    }

    this.#operations.set(operation.id, { pluginId, operation });
    return ok(undefined);
  }

  public registerAll(
    pluginId: PluginId,
    operations: readonly OperationDefinition[],
  ): Result<void, CloudPilotError> {
    for (const operation of operations) {
      const result = this.register(pluginId, operation);
      if (!result.ok) return result;
    }
    return ok(undefined);
  }

  public get(id: OperationId): Result<RegisteredOperation, CloudPilotError> {
    const found = this.#operations.get(id);
    if (found === undefined) {
      return err(new NotFoundError('Unknown operation', { context: { operation: id } }));
    }
    return ok(found);
  }

  public has(id: OperationId): boolean {
    return this.#operations.has(id);
  }

  public all(): readonly RegisteredOperation[] {
    return [...this.#operations.values()];
  }

  /** Operations a given transport should expose, per their declared exposure. */
  public forTransport(kind: TransportKind): readonly RegisteredOperation[] {
    return this.all().filter((entry) => entry.operation.exposure[kind] !== undefined);
  }
}
