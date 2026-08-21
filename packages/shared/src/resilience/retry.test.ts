import type { Result } from '@cloudpilot/types';
import { describe, expect, it, vi } from 'vitest';

import { ExternalServiceError, ValidationError, type CloudPilotError } from '../errors/errors.js';
import { err, ok } from '../result/result.js';
import { computeBackoffDelay, retry, withTimeout } from './retry.js';

/** Deterministic test doubles — no wall-clock waiting, no randomness. */
const noSleep = (): Promise<void> => Promise.resolve();
const fixedRandom = (): number => 0.5;

const baseOptions = {
  maxAttempts: 3,
  baseDelayMs: 100,
  maxDelayMs: 5_000,
  sleep: noSleep,
  random: fixedRandom,
};

describe('computeBackoffDelay', () => {
  it('grows exponentially before jitter is applied', () => {
    const maxJitter = (): number => 0.999_999;
    expect(computeBackoffDelay(0, 100, 5_000, maxJitter)).toBe(99);
    expect(computeBackoffDelay(1, 100, 5_000, maxJitter)).toBe(199);
    expect(computeBackoffDelay(2, 100, 5_000, maxJitter)).toBe(399);
  });

  it('caps the exponential term', () => {
    const maxJitter = (): number => 0.999_999;
    expect(computeBackoffDelay(20, 100, 5_000, maxJitter)).toBe(4_999);
  });

  it('applies full jitter, so the delay can be zero', () => {
    expect(computeBackoffDelay(5, 100, 5_000, () => 0)).toBe(0);
  });

  it('spreads delays across the whole window rather than clustering', () => {
    // Full jitter is what prevents a thundering herd; assert the spread is real.
    const samples = Array.from({ length: 200 }, () => computeBackoffDelay(4, 100, 5_000));
    const distinct = new Set(samples);
    expect(distinct.size).toBeGreaterThan(50);
    expect(Math.min(...samples)).toBeLessThan(400);
    expect(Math.max(...samples)).toBeGreaterThan(1_200);
  });
});

describe('retry', () => {
  it('returns immediately on success without retrying', async () => {
    const operation = vi.fn((): Promise<Result<string, CloudPilotError>> =>
      Promise.resolve(ok('done')),
    );

    const result = await retry(operation, baseOptions);

    expect(result.ok && result.value).toBe('done');
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('retries a retryable failure and succeeds', async () => {
    const operation = vi
      .fn<(attempt: number) => Promise<Result<string, CloudPilotError>>>()
      .mockResolvedValueOnce(err(new ExternalServiceError('throttled')))
      .mockResolvedValueOnce(err(new ExternalServiceError('throttled')))
      .mockResolvedValueOnce(ok('recovered'));

    const result = await retry(operation, baseOptions);

    expect(result.ok && result.value).toBe('recovered');
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it('does not retry a non-retryable failure', async () => {
    // A validation error will fail identically every time; retrying it only
    // multiplies load against a service that already rejected the request.
    const operation = vi.fn((): Promise<Result<string, CloudPilotError>> =>
      Promise.resolve(err(new ValidationError('bad input'))),
    );

    const result = await retry(operation, baseOptions);

    expect(result.ok).toBe(false);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('stops at maxAttempts and returns the last error', async () => {
    const operation = vi.fn((): Promise<Result<string, CloudPilotError>> =>
      Promise.resolve(err(new ExternalServiceError('still down'))),
    );

    const result = await retry(operation, baseOptions);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toBe('still down');
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it('abandons retries once the total time budget would be exceeded', async () => {
    let clock = 0;
    const operation = vi.fn((): Promise<Result<string, CloudPilotError>> =>
      Promise.resolve(err(new ExternalServiceError('slow'))),
    );

    const result = await retry(operation, {
      ...baseOptions,
      maxAttempts: 10,
      totalTimeoutMs: 150,
      now: () => {
        clock += 100;
        return clock;
      },
    });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('TIMEOUT');
    // A caller's deadline outranks a remaining retry budget.
    expect(operation.mock.calls.length).toBeLessThan(10);
  });

  it('honours a caller-supplied retryability override', async () => {
    const operation = vi
      .fn<(attempt: number) => Promise<Result<string, CloudPilotError>>>()
      .mockResolvedValueOnce(err(new ValidationError('normally not retryable')))
      .mockResolvedValueOnce(ok('forced through'));

    const result = await retry(operation, { ...baseOptions, isRetryable: () => true });

    expect(result.ok && result.value).toBe('forced through');
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it('reports each retry through the observability hook', async () => {
    const onRetry = vi.fn();
    const operation = vi
      .fn<(attempt: number) => Promise<Result<string, CloudPilotError>>>()
      .mockResolvedValueOnce(err(new ExternalServiceError('first')))
      .mockResolvedValueOnce(ok('ok'));

    await retry(operation, { ...baseOptions, onRetry });

    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]?.[1]).toBe(0);
  });

  it('passes the zero-based attempt number to the operation', async () => {
    const seen: number[] = [];
    const operation = (attempt: number): Promise<Result<string, CloudPilotError>> => {
      seen.push(attempt);
      return Promise.resolve(err(new ExternalServiceError('again')));
    };

    await retry(operation, baseOptions);

    expect(seen).toEqual([0, 1, 2]);
  });

  it('rejects a maxAttempts below 1 instead of looping zero times silently', async () => {
    const result = await retry(() => Promise.resolve(ok('never called')), {
      ...baseOptions,
      maxAttempts: 0,
    });

    expect(result.ok).toBe(false);
  });
});

describe('withTimeout', () => {
  it('passes a result through when the operation finishes in time', async () => {
    const result = await withTimeout(() => Promise.resolve(ok('fast')), 1_000, 'fast op');
    expect(result.ok && result.value).toBe('fast');
  });

  it('releases the caller when the operation overruns', async () => {
    const neverSettles = (): Promise<Result<string, CloudPilotError>> =>
      new Promise(() => {
        /* intentionally never resolves */
      });

    const result = await withTimeout(neverSettles, 10, 'hanging op');

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('TIMEOUT');
    expect(!result.ok && result.error.context).toMatchObject({ description: 'hanging op' });
  });
});
