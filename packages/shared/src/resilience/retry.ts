import type { Result } from '@cloudpilot/types';

import {
  isRetryable,
  TimeoutError,
  toCloudPilotError,
  type CloudPilotError,
} from '../errors/errors.js';
import { err, ok } from '../result/result.js';

export interface RetryOptions {
  /** Total attempts including the first. Must be >= 1. */
  readonly maxAttempts: number;
  /** Delay before the first retry, in milliseconds. */
  readonly baseDelayMs: number;
  /** Ceiling for a single backoff delay, in milliseconds. */
  readonly maxDelayMs: number;
  /**
   * Wall-clock budget for all attempts combined. The operation stops retrying
   * once exceeded, even with attempts remaining — a caller's deadline matters
   * more than an exhausted retry count.
   */
  readonly totalTimeoutMs?: number;
  /** Overrides the default `error.retryable` classification. */
  readonly isRetryable?: (error: CloudPilotError, attempt: number) => boolean;
  /** Observability hook; invoked before each delay. */
  readonly onRetry?: (error: CloudPilotError, attempt: number, delayMs: number) => void;
  /** Injected for deterministic tests. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Injected for deterministic tests. Must return a value in [0, 1). */
  readonly random?: () => number;
  /** Injected for deterministic tests. */
  readonly now?: () => number;
}

export const DEFAULT_RETRY_OPTIONS: Readonly<
  Pick<RetryOptions, 'maxAttempts' | 'baseDelayMs' | 'maxDelayMs'>
> = {
  maxAttempts: 3,
  baseDelayMs: 100,
  maxDelayMs: 5_000,
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Computes a backoff delay using **full jitter**.
 *
 * `delay = random(0, min(cap, base * 2^attempt))`
 *
 * Exponential backoff alone synchronises clients: everything that failed
 * together retries together, and the recovering service is hit by the same
 * thundering herd that knocked it over. Full jitter spreads retries across the
 * whole window, which AWS's own guidance shows minimises both contention and
 * total completion time.
 *
 * @param attempt zero-based index of the completed attempt
 */
export function computeBackoffDelay(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number = Math.random,
): number {
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  return Math.floor(random() * exponential);
}

/**
 * Retries an operation that returns a `Result`.
 *
 * Retryability is decided by the error itself (`CloudPilotError.retryable`)
 * rather than by the call site, so the code that knows whether an operation is
 * safe to repeat is the code that decides. Unknown failures are never retried.
 */
export async function retry<TValue>(
  operation: (attempt: number) => Promise<Result<TValue, CloudPilotError>>,
  options: RetryOptions,
): Promise<Result<TValue, CloudPilotError>> {
  const {
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    totalTimeoutMs,
    isRetryable: isRetryableOverride,
    onRetry,
    sleep = defaultSleep,
    random = Math.random,
    now = Date.now,
  } = options;

  if (maxAttempts < 1) {
    return err(toCloudPilotError(new Error('maxAttempts must be at least 1'), { maxAttempts }));
  }

  const startedAt = now();
  let lastError: CloudPilotError | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const result = await operation(attempt);
    if (result.ok) return result;

    lastError = result.error;

    const isFinalAttempt = attempt === maxAttempts - 1;
    if (isFinalAttempt) break;

    const retryable = isRetryableOverride
      ? isRetryableOverride(result.error, attempt)
      : isRetryable(result.error);
    if (!retryable) return result;

    const delayMs = computeBackoffDelay(attempt, baseDelayMs, maxDelayMs, random);

    if (totalTimeoutMs !== undefined && now() - startedAt + delayMs >= totalTimeoutMs) {
      return err(
        new TimeoutError('Retry budget exhausted before the operation succeeded', {
          cause: result.error,
          context: { attempts: attempt + 1, totalTimeoutMs, elapsedMs: now() - startedAt },
        }),
      );
    }

    onRetry?.(result.error, attempt, delayMs);
    await sleep(delayMs);
  }

  return err(
    lastError ??
      toCloudPilotError(new Error('Retry completed without producing a result'), { maxAttempts }),
  );
}

/**
 * Rejects an operation that exceeds `timeoutMs`.
 *
 * The underlying promise is not cancelled — JavaScript offers no general
 * mechanism for that — so adapters wrapping real I/O should also pass an
 * `AbortSignal` to the transport. This guarantees the *caller* is released on
 * time, which is what protects an upstream deadline.
 */
export async function withTimeout<TValue>(
  operation: () => Promise<Result<TValue, CloudPilotError>>,
  timeoutMs: number,
  description: string,
): Promise<Result<TValue, CloudPilotError>> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<Result<TValue, CloudPilotError>>((resolve) => {
    timer = setTimeout(() => {
      resolve(
        err(
          new TimeoutError(`Operation timed out: ${description}`, {
            context: { timeoutMs, description },
          }),
        ),
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([operation(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Re-exported so callers can construct a success without importing two modules. */
export { ok };
