import { AsyncLocalStorage } from 'node:async_hooks';

import type { CorrelationId } from '@cloudpilot/types';

/**
 * Ambient correlation context.
 *
 * Carried in `AsyncLocalStorage` rather than threaded through every signature.
 * Threading it manually means every function that might one day log needs a
 * context parameter, and the one place someone forgets is exactly where an
 * incident's trail goes cold.
 *
 * The explicit `OperationContext.correlationId` remains the contract for code
 * that *has* a context; this is the fallback for everything beneath it —
 * retry hooks, adapters, third-party callbacks — where no parameter reaches.
 */

export interface CorrelationScope {
  readonly correlationId: CorrelationId;
  readonly traceId?: string;
  readonly spanId?: string;
  /** Additional fields attached to every log line inside the scope. */
  readonly fields?: Readonly<Record<string, string>>;
}

const storage = new AsyncLocalStorage<CorrelationScope>();

/** Runs `fn` with a correlation scope active for its whole async subtree. */
export function withCorrelation<T>(scope: CorrelationScope, fn: () => T): T {
  return storage.run(scope, fn);
}

/** The active scope, or `undefined` outside one. */
export function currentCorrelation(): CorrelationScope | undefined {
  return storage.getStore();
}

/**
 * Fields the active scope contributes to a log line.
 *
 * Returns an empty object outside a scope rather than throwing: logging must
 * never fail because of where it was called from.
 */
export function correlationFields(): Readonly<Record<string, string>> {
  const scope = storage.getStore();
  if (scope === undefined) return {};

  return {
    correlationId: scope.correlationId,
    ...(scope.traceId === undefined ? {} : { traceId: scope.traceId }),
    ...(scope.spanId === undefined ? {} : { spanId: scope.spanId }),
    ...scope.fields,
  };
}
