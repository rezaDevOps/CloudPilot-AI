import type { CloudRequestContext } from '@cloudpilot/cloud';
import { InMemoryLogger, InMemoryMetrics, NoOpTracer } from '@cloudpilot/kernel';
import type { CorrelationId } from '@cloudpilot/types';
import { describe, expect, it, vi } from 'vitest';

import { AwsRequestExecutor, type RequestBudget } from './execute.js';
import { TokenBucket } from './throttle.js';

function context(overrides: Partial<CloudRequestContext> = {}): CloudRequestContext {
  return { correlationId: 'corr-1' as CorrelationId, ...overrides };
}

function budget(limit = 10): RequestBudget {
  return { consumed: 0, limit };
}

function createExecutor(overrides: Record<string, unknown> = {}): {
  executor: AwsRequestExecutor;
  logger: InMemoryLogger;
  metrics: InMemoryMetrics;
} {
  const logger = new InMemoryLogger();
  const metrics = new InMemoryMetrics();

  const executor = new AwsRequestExecutor({
    logger,
    metrics,
    tracing: new NoOpTracer(),
    region: 'eu-west-1',
    // Deterministic: no wall-clock waiting, no jitter randomness.
    sleep: () => Promise.resolve(),
    random: () => 0.5,
    ratePerSecond: 1000,
    burst: 1000,
    ...overrides,
  });

  return { executor, logger, metrics };
}

/** SDK errors extend Error; the fixtures mirror that. */
function awsFailure(name: string): Error {
  return Object.assign(new Error(`${name} occurred`), { name, $metadata: {} });
}

function throttled(): Error {
  return awsFailure('ThrottlingException');
}

describe('request budgeting', () => {
  it('counts every attempt as a billable request', async () => {
    const { executor } = createExecutor();
    const tracker = budget();

    await executor.execute({
      service: 'ce',
      operation: 'GetCostAndUsage',
      context: context(),
      budget: tracker,
      send: () => Promise.resolve('ok'),
    });

    expect(tracker.consumed).toBe(1);
  });

  it('counts retries against the budget, because a retry is also billable', async () => {
    const { executor } = createExecutor();
    const tracker = budget();
    const send = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(throttled())
      .mockResolvedValueOnce('recovered');

    await executor.execute({
      service: 'ce',
      operation: 'GetCostAndUsage',
      context: context(),
      budget: tracker,
      send,
    });

    expect(tracker.consumed).toBe(2);
  });

  it('refuses to spend beyond the ceiling', async () => {
    const { executor } = createExecutor();
    const tracker: RequestBudget = { consumed: 3, limit: 3 };
    const send = vi.fn(() => Promise.resolve('never'));

    const result = await executor.execute({
      service: 'ce',
      operation: 'GetCostAndUsage',
      context: context(),
      budget: tracker,
      send,
    });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('BUDGET_EXCEEDED');
    expect(send).not.toHaveBeenCalled();
  });

  it('stops retrying once the budget is exhausted mid-flight', async () => {
    const { executor } = createExecutor({ maxAttempts: 10 });
    const tracker = budget(2);
    const send = vi.fn(() => Promise.reject(throttled()));

    const result = await executor.execute({
      service: 'ce',
      operation: 'GetCostAndUsage',
      context: context(),
      budget: tracker,
      send,
    });

    expect(result.ok).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('retry behaviour', () => {
  it('retries a throttled request and succeeds', async () => {
    const { executor, metrics } = createExecutor();
    const send = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(throttled())
      .mockResolvedValueOnce('recovered');

    const result = await executor.execute({
      service: 'ce',
      operation: 'GetCostAndUsage',
      context: context(),
      budget: budget(),
      send,
    });

    expect(result.ok && result.value).toBe('recovered');
    expect(metrics.counterTotal('aws.request.retried')).toBe(1);
  });

  it('does not retry a validation failure', async () => {
    const { executor } = createExecutor();
    const send = vi.fn(() => Promise.reject(awsFailure('ValidationException')));

    const result = await executor.execute({
      service: 'ce',
      operation: 'GetCostAndUsage',
      context: context(),
      budget: budget(),
      send,
    });

    expect(result.ok).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('returns a translated error, never the SDK object', async () => {
    const { executor } = createExecutor();
    const original = awsFailure('ValidationException');

    const result = await executor.execute({
      service: 'ce',
      operation: 'GetCostAndUsage',
      context: context(),
      budget: budget(),
      send: () => Promise.reject(original),
    });

    expect(!result.ok && result.error.code).toBe('VALIDATION');
    expect(!result.ok && result.error.cause).not.toBe(original);
  });

  it('logs a warning on each retry', async () => {
    const { executor, logger } = createExecutor();
    const send = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(throttled())
      .mockResolvedValueOnce('ok');

    await executor.execute({
      service: 'ce',
      operation: 'GetCostAndUsage',
      context: context(),
      budget: budget(),
      send,
    });

    expect(logger.logs.some((log) => log.level === 'warn')).toBe(true);
  });
});

describe('correlation', () => {
  it('binds the correlation id to every log line for the call', async () => {
    const { executor, logger } = createExecutor();

    await executor.execute({
      service: 'ce',
      operation: 'GetCostAndUsage',
      context: context({ correlationId: 'trace-abc' as CorrelationId }),
      budget: budget(),
      send: () => Promise.reject(awsFailure('ValidationException')),
    });

    const failure = logger.logs.find((log) => log.level === 'error');
    expect(failure?.fields).toMatchObject({
      correlationId: 'trace-abc',
      service: 'ce',
      operation: 'GetCostAndUsage',
      region: 'eu-west-1',
    });
  });

  it('includes the idempotency key when one was supplied', async () => {
    const { executor, logger } = createExecutor();

    await executor.execute({
      service: 'ce',
      operation: 'GetCostAndUsage',
      context: context({ idempotencyKey: 'week-31' }),
      budget: budget(),
      send: () => Promise.reject(awsFailure('ValidationException')),
    });

    expect(logger.logs.find((log) => log.level === 'error')?.fields).toMatchObject({
      idempotencyKey: 'week-31',
    });
  });
});

describe('deadlines', () => {
  it('refuses to send once the caller deadline has passed', async () => {
    const { executor } = createExecutor();
    const send = vi.fn(() => Promise.resolve('never'));

    const result = await executor.execute({
      service: 'ce',
      operation: 'GetCostAndUsage',
      context: context({ deadline: '2020-01-01T00:00:00.000Z' as never }),
      budget: budget(),
      send,
    });

    expect(result.ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('idempotent coalescing', () => {
  it('collapses concurrent identical reads onto one request', async () => {
    // At $0.01 per Cost Explorer request, five dashboard panels asking for the
    // same week must cost $0.01, not $0.05.
    const { executor, metrics } = createExecutor();
    let calls = 0;

    const send = async (): Promise<string> => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return 'series';
    };

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        executor.execute({
          service: 'ce',
          operation: 'GetCostAndUsage',
          context: context(),
          budget: budget(),
          send,
          coalesceKey: 'week-31',
        }),
      ),
    );

    expect(calls).toBe(1);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(metrics.counterTotal('aws.request.coalesced')).toBe(4);
  });

  it('does not coalesce different keys', async () => {
    const { executor } = createExecutor();
    let calls = 0;
    const send = (): Promise<string> => {
      calls += 1;
      return Promise.resolve('x');
    };

    await Promise.all([
      executor.execute({
        service: 'ce',
        operation: 'GetCostAndUsage',
        context: context(),
        budget: budget(),
        send,
        coalesceKey: 'week-31',
      }),
      executor.execute({
        service: 'ce',
        operation: 'GetCostAndUsage',
        context: context(),
        budget: budget(),
        send,
        coalesceKey: 'week-32',
      }),
    ]);

    expect(calls).toBe(2);
  });

  it('shares a failure with every coalesced caller', async () => {
    const { executor } = createExecutor();

    const send = async (): Promise<string> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw awsFailure('ValidationException');
    };

    const results = await Promise.all(
      Array.from({ length: 3 }, () =>
        executor.execute({
          service: 'ce',
          operation: 'GetCostAndUsage',
          context: context(),
          budget: budget(),
          send,
          coalesceKey: 'shared',
        }),
      ),
    );

    expect(results.every((result) => !result.ok)).toBe(true);
  });

  it('releases the key so a later call is not served a stale promise', async () => {
    const { executor } = createExecutor();
    let calls = 0;
    const send = (): Promise<string> => {
      calls += 1;
      return Promise.resolve('x');
    };

    await executor.execute({
      service: 'ce',
      operation: 'Get',
      context: context(),
      budget: budget(),
      send,
      coalesceKey: 'k',
    });
    await executor.execute({
      service: 'ce',
      operation: 'Get',
      context: context(),
      budget: budget(),
      send,
      coalesceKey: 'k',
    });

    expect(calls).toBe(2);
  });
});

describe('observability', () => {
  it('counts sent and failed requests separately', async () => {
    const { executor, metrics } = createExecutor();

    await executor.execute({
      service: 'ce',
      operation: 'GetCostAndUsage',
      context: context(),
      budget: budget(),
      send: () => Promise.reject(awsFailure('ValidationException')),
    });

    expect(metrics.counterTotal('aws.request.sent')).toBe(1);
    expect(metrics.counterTotal('aws.request.failed')).toBe(1);
  });

  it('records request duration', async () => {
    const { executor, metrics } = createExecutor();

    await executor.execute({
      service: 'ce',
      operation: 'GetCostAndUsage',
      context: context(),
      budget: budget(),
      send: () => Promise.resolve('ok'),
    });

    expect(metrics.recorded.some((m) => m.name === 'aws.request.duration')).toBe(true);
  });
});

describe('TokenBucket', () => {
  it('permits a burst up to its capacity', () => {
    const bucket = new TokenBucket({ ratePerSecond: 1, burst: 3, now: () => 0 });

    expect(bucket.tryAcquire()).toBe(true);
    expect(bucket.tryAcquire()).toBe(true);
    expect(bucket.tryAcquire()).toBe(true);
    expect(bucket.tryAcquire()).toBe(false);
  });

  it('refills at the configured rate', () => {
    let now = 0;
    const bucket = new TokenBucket({ ratePerSecond: 2, burst: 2, now: () => now });

    bucket.tryAcquire();
    bucket.tryAcquire();
    expect(bucket.tryAcquire()).toBe(false);

    now = 500;
    expect(bucket.tryAcquire()).toBe(true);
  });

  it('never exceeds its burst capacity when idle', () => {
    let now = 0;
    const bucket = new TokenBucket({ ratePerSecond: 10, burst: 2, now: () => now });

    now = 60_000;
    expect(bucket.available).toBeLessThanOrEqual(2);
  });

  it('waits rather than rejecting when acquiring', async () => {
    let now = 0;
    const slept: number[] = [];

    const bucket = new TokenBucket({
      ratePerSecond: 1,
      burst: 1,
      now: () => now,
      sleep: (ms) => {
        slept.push(ms);
        now += ms;
        return Promise.resolve();
      },
    });

    await bucket.acquire();
    await bucket.acquire();

    expect(slept).toHaveLength(1);
    expect(slept[0]).toBeGreaterThan(0);
  });
});
