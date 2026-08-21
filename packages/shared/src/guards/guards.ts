import type { NonEmptyArray } from '@cloudpilot/types';

import { DomainError } from '../errors/errors.js';

/**
 * Proves a switch or union is exhaustive.
 *
 * Placed in the default branch, this turns "someone added a variant and forgot
 * a case" from a runtime surprise into a compile error — which is what keeps
 * adding an agent, a port or an error code safe as the platform grows.
 */
export function assertNever(value: never, context?: string): never {
  throw new DomainError(
    `Unhandled variant${context === undefined ? '' : ` in ${context}`}: ${JSON.stringify(value)}`,
    { context: { received: String(value) } },
  );
}

export function isDefined<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

export function isNonEmptyArray<T>(value: readonly T[]): value is NonEmptyArray<T> {
  return value.length > 0;
}

/**
 * Asserts an invariant the code cannot recover from.
 *
 * Reserved for programmer errors. Anything a caller could plausibly handle —
 * bad input, a downstream failure — must be a `Result` instead.
 */
export function invariant(condition: boolean, message: string): asserts condition {
  if (!condition) throw new DomainError(`Invariant violated: ${message}`);
}
