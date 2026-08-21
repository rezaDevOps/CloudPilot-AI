import type { Err, Ok, Result } from '@cloudpilot/types';

/** Constructs a success. */
export function ok<TValue>(value: TValue): Ok<TValue> {
  return { ok: true, value };
}

/** Constructs a failure. */
export function err<TError>(error: TError): Err<TError> {
  return { ok: false, error };
}

export function isOk<TValue, TError>(result: Result<TValue, TError>): result is Ok<TValue> {
  return result.ok;
}

export function isErr<TValue, TError>(result: Result<TValue, TError>): result is Err<TError> {
  return !result.ok;
}

/** Transforms the success value, leaving a failure untouched. */
export function map<TValue, TNext, TError>(
  result: Result<TValue, TError>,
  fn: (value: TValue) => TNext,
): Result<TNext, TError> {
  return result.ok ? ok(fn(result.value)) : result;
}

/** Transforms the failure, leaving a success untouched. */
export function mapErr<TValue, TError, TNextError>(
  result: Result<TValue, TError>,
  fn: (error: TError) => TNextError,
): Result<TValue, TNextError> {
  return result.ok ? result : err(fn(result.error));
}

/**
 * Chains an operation that may itself fail, short-circuiting on the first
 * failure. This is what keeps use cases free of nested `if (!result.ok)`
 * pyramids.
 */
export function andThen<TValue, TNext, TError, TNextError>(
  result: Result<TValue, TError>,
  fn: (value: TValue) => Result<TNext, TNextError>,
): Result<TNext, TError | TNextError> {
  return result.ok ? fn(result.value) : result;
}

/** Returns the success value, or `fallback` on failure. */
export function unwrapOr<TValue, TError>(result: Result<TValue, TError>, fallback: TValue): TValue {
  return result.ok ? result.value : fallback;
}

/** Returns the success value, or computes one from the failure. */
export function unwrapOrElse<TValue, TError>(
  result: Result<TValue, TError>,
  fn: (error: TError) => TValue,
): TValue {
  return result.ok ? result.value : fn(result.error);
}

/**
 * Collects many results into one, failing on the first failure encountered.
 *
 * Fail-fast rather than accumulating: callers that need every failure — form
 * validation, for instance — should use `partition` instead, which is explicit
 * about the cost of continuing past the first error.
 */
export function all<TValue, TError>(
  results: readonly Result<TValue, TError>[],
): Result<readonly TValue[], TError> {
  const values: TValue[] = [];
  for (const result of results) {
    if (!result.ok) return result;
    values.push(result.value);
  }
  return ok(values);
}

/** Splits results into successes and failures, discarding neither. */
export function partition<TValue, TError>(
  results: readonly Result<TValue, TError>[],
): { readonly values: readonly TValue[]; readonly errors: readonly TError[] } {
  const values: TValue[] = [];
  const errors: TError[] = [];
  for (const result of results) {
    if (result.ok) values.push(result.value);
    else errors.push(result.error);
  }
  return { values, errors };
}

/**
 * Bridges a throwing async API into the `Result` world.
 *
 * Every adapter wrapping a third-party SDK should funnel through this, so a
 * thrown SDK error becomes a typed failure at the boundary rather than
 * propagating as an exception through domain code.
 */
export async function fromPromise<TValue, TError>(
  promise: Promise<TValue>,
  onError: (cause: unknown) => TError,
): Promise<Result<TValue, TError>> {
  try {
    return ok(await promise);
  } catch (cause: unknown) {
    return err(onError(cause));
  }
}

/** Synchronous counterpart of {@link fromPromise}. */
export function fromThrowable<TValue, TError>(
  fn: () => TValue,
  onError: (cause: unknown) => TError,
): Result<TValue, TError> {
  try {
    return ok(fn());
  } catch (cause: unknown) {
    return err(onError(cause));
  }
}
