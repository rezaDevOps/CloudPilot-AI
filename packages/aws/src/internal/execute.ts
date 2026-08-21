import type { CloudRequestContext } from '@cloudpilot/cloud';
import type { LoggerPort, MetricsPort, TracingPort } from '@cloudpilot/kernel';
import {
  BudgetExceededError,
  DEFAULT_RETRY_OPTIONS,
  err,
  ok,
  retry,
  type CloudPilotError,
} from '@cloudpilot/shared';
import type { Result } from '@cloudpilot/types';

import { mapAwsError } from './errors.js';
import { TokenBucket } from './throttle.js';

/**
 * The single path through which every AWS SDK call is made.
 *
 * Concentrating the cross-cutting concerns here — rather than repeating them in
 * each gateway — is what lets `packages/aws` own retry, throttling, budgeting,
 * idempotency and correlation as promised. A gateway supplies only the SDK call
 * itself; it cannot forget to instrument, rate-limit or classify it.
 */

export interface RequestBudget {
  /** Billable requests consumed so far by the operation that owns this budget. */
  consumed: number;
  /** Hard ceiling. Exceeding it fails rather than continuing to spend. */
  readonly limit: number;
}

export interface ExecutorDependencies {
  readonly logger: LoggerPort;
  readonly metrics: MetricsPort;
  readonly tracing: TracingPort;
  readonly region: string;
  /** Sustained request rate. Cost Explorer's real limit is low. */
  readonly ratePerSecond?: number;
  readonly burst?: number;
  readonly maxAttempts?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

export interface ExecuteOptions<T> {
  readonly service: string;
  readonly operation: string;
  readonly context: CloudRequestContext;
  readonly budget: RequestBudget;
  /** The SDK call. Its result never leaves this module untranslated. */
  readonly send: () => Promise<T>;
  /**
   * Key for coalescing concurrent identical reads onto one in-flight request.
   *
   * Absent means "do not coalesce" — correct for anything mutating, where two
   * callers must produce two effects.
   */
  readonly coalesceKey?: string;
}

/**
 * Wraps SDK calls with budgeting, throttling, retry, tracing, metrics and
 * error translation.
 */
export class AwsRequestExecutor {
  readonly #deps: ExecutorDependencies;
  readonly #bucket: TokenBucket;
  readonly #inFlight = new Map<string, Promise<unknown>>();

  public constructor(deps: ExecutorDependencies) {
    this.#deps = deps;
    this.#bucket = new TokenBucket({
      ratePerSecond: deps.ratePerSecond ?? 5,
      burst: deps.burst ?? 5,
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
    });
  }

  public async execute<T>(options: ExecuteOptions<T>): Promise<Result<T, CloudPilotError>> {
    const { service, operation, coalesceKey } = options;

    // Coalescing happens before budgeting: a request that never leaves the
    // process is not billable, so it must not consume budget either. This is
    // what makes several dashboard panels asking for the same week cost $0.01
    // rather than $0.05.
    if (coalesceKey !== undefined) {
      const pending = this.#inFlight.get(coalesceKey);
      if (pending !== undefined) {
        this.#deps.metrics.counter('aws.request.coalesced', 1, { service, operation });
        try {
          return ok((await pending) as T);
        } catch (cause: unknown) {
          return err(mapAwsError(cause, { operation, service, region: this.#deps.region }));
        }
      }
    }

    const attempt = this.#run(options);

    if (coalesceKey !== undefined) {
      // Store the raw promise so a concurrent caller can await the same work.
      const raw = attempt.then((result) => {
        if (!result.ok) throw result.error;
        return result.value;
      });
      // A rejection here is delivered to whoever awaits `raw`; attaching a
      // no-op handler prevents an unhandled rejection when nobody does.
      raw.catch(() => undefined);

      this.#inFlight.set(coalesceKey, raw);
      try {
        return await attempt;
      } finally {
        this.#inFlight.delete(coalesceKey);
      }
    }

    return await attempt;
  }

  async #run<T>(options: ExecuteOptions<T>): Promise<Result<T, CloudPilotError>> {
    const { service, operation, context, budget, send } = options;
    const { logger, metrics, tracing, region } = this.#deps;

    const scoped = logger.child({
      service,
      operation,
      region,
      correlationId: context.correlationId,
      ...(context.idempotencyKey === undefined ? {} : { idempotencyKey: context.idempotencyKey }),
    });

    return await tracing.withSpan(`aws.${service}.${operation}`, async () => {
      const started = Date.now();

      const result = await retry<T>(
        async () => {
          // Checked per attempt, because a retry is itself a billable request.
          if (budget.consumed >= budget.limit) {
            return err(
              new BudgetExceededError('AWS request budget exhausted', {
                context: { service, operation, limit: budget.limit, consumed: budget.consumed },
              }),
            );
          }

          if (isPastDeadline(context.deadline)) {
            return err(
              mapAwsError(new Error('Deadline exceeded before request'), {
                operation,
                service,
                region,
              }),
            );
          }

          await this.#bucket.acquire();

          budget.consumed += 1;
          metrics.counter('aws.request.sent', 1, { service, operation });

          try {
            return ok(await send());
          } catch (cause: unknown) {
            const error = mapAwsError(cause, { operation, service, region });
            metrics.counter('aws.request.failed', 1, {
              service,
              operation,
              errorCode: error.code,
            });
            return err(error);
          }
        },
        {
          maxAttempts: this.#deps.maxAttempts ?? DEFAULT_RETRY_OPTIONS.maxAttempts,
          baseDelayMs: DEFAULT_RETRY_OPTIONS.baseDelayMs,
          maxDelayMs: DEFAULT_RETRY_OPTIONS.maxDelayMs,
          ...(this.#deps.sleep === undefined ? {} : { sleep: this.#deps.sleep }),
          ...(this.#deps.random === undefined ? {} : { random: this.#deps.random }),
          ...(this.#deps.now === undefined ? {} : { now: this.#deps.now }),
          onRetry: (error, attemptIndex, delayMs) => {
            scoped.warn('Retrying AWS request', {
              attempt: attemptIndex + 1,
              delayMs,
              errorCode: error.code,
            });
            metrics.counter('aws.request.retried', 1, { service, operation });
          },
        },
      );

      metrics.histogram('aws.request.duration', Date.now() - started, 'Milliseconds', {
        service,
        operation,
      });

      if (!result.ok) {
        scoped.error('AWS request failed', result.error, { errorCode: result.error.code });
      }

      return result;
    });
  }
}

function isPastDeadline(deadline: string | undefined): boolean {
  if (deadline === undefined) return false;
  const parsed = Date.parse(deadline);
  return Number.isFinite(parsed) && parsed <= Date.now();
}
