import type { CloudRequestContext, CostQuery } from '@cloudpilot/cloud';
import { InMemoryLogger, InMemoryMetrics, NoOpTracer } from '@cloudpilot/kernel';
import { DateRange } from '@cloudpilot/shared';
import type { CorrelationId } from '@cloudpilot/types';
import { describe, expect, it, vi } from 'vitest';

import { AwsRequestExecutor } from '../internal/execute.js';
import { AwsCostExplorerGateway, type CostExplorerSendFn } from './gateway.js';

function period(): DateRange {
  const range = DateRange.create('2026-07-28', '2026-08-04');
  if (!range.ok) throw new Error('bad fixture');
  return range.value;
}

function query(overrides: Partial<CostQuery> = {}): CostQuery {
  return {
    period: period(),
    granularity: 'daily',
    metric: 'amortized',
    groupBy: ['service'],
    ...overrides,
  };
}

const context: CloudRequestContext = { correlationId: 'corr-1' as CorrelationId };

function createGateway(
  send: CostExplorerSendFn,
  options: { maxPages?: number } = {},
): AwsCostExplorerGateway {
  const executor = new AwsRequestExecutor({
    logger: new InMemoryLogger(),
    metrics: new InMemoryMetrics(),
    tracing: new NoOpTracer(),
    region: 'eu-west-1',
    sleep: () => Promise.resolve(),
    random: () => 0.5,
    ratePerSecond: 1000,
    burst: 1000,
  });

  return new AwsCostExplorerGateway({
    executor,
    send,
    ...(options.maxPages === undefined ? {} : { maxPages: options.maxPages }),
  });
}

/** Builds a Cost Explorer-shaped response without importing an SDK type. */
function response(
  groups: readonly { keys: readonly string[]; amount: string }[],
  options: { nextToken?: string; estimated?: boolean; unit?: string } = {},
): unknown {
  return {
    ResultsByTime: [
      {
        TimePeriod: { Start: '2026-07-28', End: '2026-07-29' },
        Estimated: options.estimated ?? false,
        Groups: groups.map((group) => ({
          Keys: group.keys,
          Metrics: {
            AmortizedCost: { Amount: group.amount, Unit: options.unit ?? 'USD' },
          },
        })),
      },
    ],
    ...(options.nextToken === undefined ? {} : { NextPageToken: options.nextToken }),
  };
}

describe('capabilities', () => {
  it('reports what AWS supports without issuing a request', () => {
    const send = vi.fn();
    const capabilities = createGateway(send as never).capabilities();

    expect(send).not.toHaveBeenCalled();
    expect(capabilities.metrics).toContain('amortized');
    expect(capabilities.supportsTagGrouping).toBe(true);
  });

  it('declares that AWS bills per request, so callers know to cache', () => {
    expect(createGateway(vi.fn() as never).capabilities().billsPerRequest).toBe(true);
  });
});

describe('query mapping', () => {
  it('translates neutral dimensions into AWS group definitions', async () => {
    const send = vi.fn().mockResolvedValue(response([{ keys: ['AmazonEC2'], amount: '10.50' }]));
    await createGateway(send as never).query(query({ groupBy: ['service', 'region'] }), context);

    expect(send.mock.calls[0]?.[0]).toMatchObject({
      GroupBy: [
        { Type: 'DIMENSION', Key: 'SERVICE' },
        { Type: 'DIMENSION', Key: 'REGION' },
      ],
    });
  });

  it('translates the neutral metric name', async () => {
    const send = vi.fn().mockResolvedValue(response([]));
    await createGateway(send as never).query(query({ metric: 'amortized' }), context);

    expect(send.mock.calls[0]?.[0]).toMatchObject({ Metrics: ['AmortizedCost'] });
  });

  it('passes the half-open period straight through, since AWS End is exclusive too', async () => {
    const send = vi.fn().mockResolvedValue(response([]));
    await createGateway(send as never).query(query(), context);

    expect(send.mock.calls[0]?.[0]).toMatchObject({
      TimePeriod: { Start: '2026-07-28', End: '2026-08-04' },
    });
  });

  it('maps tag groupings', async () => {
    const send = vi.fn().mockResolvedValue(response([]));
    await createGateway(send as never).query(query({ groupBy: ['tag:CostCentre'] }), context);

    expect(send.mock.calls[0]?.[0]).toMatchObject({
      GroupBy: [{ Type: 'TAG', Key: 'CostCentre' }],
    });
  });

  it('rejects more than two groupings, which AWS cannot serve', async () => {
    const send = vi.fn();
    const result = await createGateway(send as never).query(
      query({ groupBy: ['service', 'region', 'account'] }),
      context,
    );

    expect(result.ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('builds include and exclude filters', async () => {
    const send = vi.fn().mockResolvedValue(response([]));
    await createGateway(send as never).query(
      query({
        filter: { include: { service: ['AmazonEC2'] }, exclude: { region: ['us-east-1'] } },
      }),
      context,
    );

    const filter = (send.mock.calls[0]?.[0] as { Filter: { And: unknown[] } }).Filter;
    expect(filter.And).toHaveLength(2);
  });
});

describe('response mapping', () => {
  it('returns entries keyed by the neutral dimension name', async () => {
    const send = vi.fn().mockResolvedValue(response([{ keys: ['AmazonEC2'], amount: '10.50' }]));
    const result = await createGateway(send as never).query(query(), context);

    expect(result.ok && result.value.entries[0]?.dimensions).toEqual({ service: 'AmazonEC2' });
  });

  it('preserves full decimal precision as exact Money', async () => {
    const send = vi
      .fn()
      .mockResolvedValue(response([{ keys: ['AmazonS3'], amount: '0.0000000123' }]));

    const result = await createGateway(send as never).query(query(), context);
    expect(result.ok && result.value.entries[0]?.amount.toDecimalString()).toBe('0.0000000123');
  });

  it('strips the AWS tag key prefix from grouped values', async () => {
    const send = vi
      .fn()
      .mockResolvedValue(response([{ keys: ['CostCentre$engineering'], amount: '5.00' }]));

    const result = await createGateway(send as never).query(
      query({ groupBy: ['tag:CostCentre'] }),
      context,
    );

    expect(result.ok && result.value.entries[0]?.dimensions).toEqual({
      'tag:CostCentre': 'engineering',
    });
  });

  it('keeps an untagged resource as an empty value rather than dropping it', async () => {
    const send = vi.fn().mockResolvedValue(response([{ keys: ['CostCentre$'], amount: '1.00' }]));
    const result = await createGateway(send as never).query(
      query({ groupBy: ['tag:CostCentre'] }),
      context,
    );

    expect(result.ok && result.value.entries[0]?.dimensions).toEqual({ 'tag:CostCentre': '' });
  });

  it('flags provider estimates', async () => {
    const send = vi
      .fn()
      .mockResolvedValue(response([{ keys: ['AmazonEC2'], amount: '1.00' }], { estimated: true }));

    const result = await createGateway(send as never).query(query(), context);

    expect(result.ok && result.value.metadata.containsEstimates).toBe(true);
    expect(result.ok && result.value.entries[0]?.estimated).toBe(true);
  });

  it('handles an ungrouped total', async () => {
    const send = vi.fn().mockResolvedValue({
      ResultsByTime: [
        {
          TimePeriod: { Start: '2026-07-28', End: '2026-07-29' },
          Total: { AmortizedCost: { Amount: '42.00', Unit: 'USD' } },
        },
      ],
    });

    const result = await createGateway(send as never).query(query({ groupBy: [] }), context);

    expect(result.ok && result.value.entries).toHaveLength(1);
    expect(result.ok && result.value.entries[0]?.amount.toDecimalString()).toBe('42');
  });

  it('treats a zero-spend period as empty rather than an error', async () => {
    const send = vi.fn().mockResolvedValue({
      ResultsByTime: [{ TimePeriod: { Start: '2026-07-28', End: '2026-07-29' } }],
    });

    const result = await createGateway(send as never).query(query({ groupBy: [] }), context);

    expect(result.ok).toBe(true);
    expect(result.ok && result.value.entries).toHaveLength(0);
  });

  it('rejects a series that mixes currencies', async () => {
    // Summing across currencies produces a number that is not any real amount,
    // so failing is the only correct response.
    const send = vi.fn().mockResolvedValue({
      ResultsByTime: [
        {
          TimePeriod: { Start: '2026-07-28', End: '2026-07-29' },
          Groups: [
            { Keys: ['A'], Metrics: { AmortizedCost: { Amount: '1.00', Unit: 'USD' } } },
            { Keys: ['B'], Metrics: { AmortizedCost: { Amount: '2.00', Unit: 'EUR' } } },
          ],
        },
      ],
    });

    const result = await createGateway(send as never).query(query(), context);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('VALIDATION');
  });
});

describe('pagination', () => {
  it('drains every page without exposing a token', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(
        response([{ keys: ['AmazonEC2'], amount: '10.00' }], { nextToken: 'p2' }),
      )
      .mockResolvedValueOnce(
        response([{ keys: ['AmazonS3'], amount: '5.00' }], { nextToken: 'p3' }),
      )
      .mockResolvedValueOnce(response([{ keys: ['AmazonRDS'], amount: '2.50' }]));

    const result = await createGateway(send as never).query(query(), context);

    expect(send).toHaveBeenCalledTimes(3);
    expect(result.ok && result.value.entries).toHaveLength(3);
    expect(result.ok && result.value.metadata.truncated).toBe(false);
    // The neutral result carries no cursor of any kind.
    expect(result.ok && Object.keys(result.value)).not.toContain('nextToken');
  });

  it('forwards the page token on subsequent requests', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(response([], { nextToken: 'p2' }))
      .mockResolvedValueOnce(response([]));

    await createGateway(send as never).query(query(), context);

    expect(send.mock.calls[0]?.[0]).not.toHaveProperty('NextPageToken');
    expect(send.mock.calls[1]?.[0]).toMatchObject({ NextPageToken: 'p2' });
  });

  it('stops at the page ceiling and says so, rather than looping forever', async () => {
    const send = vi.fn().mockResolvedValue(
      response([{ keys: ['X'], amount: '1.00' }], {
        nextToken: 'always-more',
      }),
    );

    const result = await createGateway(send as never, { maxPages: 3 }).query(query(), context);

    expect(send).toHaveBeenCalledTimes(3);
    expect(result.ok && result.value.metadata.truncated).toBe(true);
  });

  it('reports how many billable requests the query consumed', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(response([], { nextToken: 'p2' }))
      .mockResolvedValueOnce(response([]));

    const result = await createGateway(send as never).query(query(), context);

    expect(result.ok && result.value.metadata.requestCount).toBe(2);
  });
});

describe('total granularity', () => {
  it('folds buckets into one, since AWS has no TOTAL granularity', async () => {
    const send = vi.fn().mockResolvedValue({
      ResultsByTime: [
        {
          TimePeriod: { Start: '2026-07-28', End: '2026-07-29' },
          Groups: [
            { Keys: ['AmazonEC2'], Metrics: { AmortizedCost: { Amount: '10.00', Unit: 'USD' } } },
          ],
        },
        {
          TimePeriod: { Start: '2026-07-29', End: '2026-07-30' },
          Groups: [
            { Keys: ['AmazonEC2'], Metrics: { AmortizedCost: { Amount: '5.50', Unit: 'USD' } } },
          ],
        },
      ],
    });

    const result = await createGateway(send as never).query(
      query({ granularity: 'total' }),
      context,
    );

    expect(result.ok && result.value.entries).toHaveLength(1);
    expect(result.ok && result.value.entries[0]?.amount.toDecimalString()).toBe('15.5');
    expect(result.ok && result.value.entries[0]?.period.equals(period())).toBe(true);
  });
});

describe('failures', () => {
  it('surfaces a translated error rather than the SDK object', async () => {
    const original = Object.assign(new Error('no data'), {
      name: 'DataUnavailableException',
      $metadata: {},
    });
    const send = vi.fn().mockRejectedValue(original);

    const result = await createGateway(send as never).query(query(), context);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('VALIDATION');
    expect(!result.ok && result.error.cause).not.toBe(original);
  });

  it('reports the provider on every successful series', async () => {
    const send = vi.fn().mockResolvedValue(response([]));
    const result = await createGateway(send as never).query(query(), context);

    expect(result.ok && result.value.metadata.provider).toBe('aws');
  });
});
