import { DateRange } from '@cloudpilot/shared';
import { describe, expect, it } from 'vitest';

import { AWS, type CloudRequestContext } from '../provider.js';
import { SampleCostGateway } from './sample-gateway.js';

/**
 * The offline gateway.
 *
 * It lives beside the port it implements because three entry points need it —
 * the CLI, the MCP server and the web application — and each previously kept a
 * copy. Its determinism is a feature every one of them depends on: a screenshot
 * baseline, an E2E assertion on `$814.40` and a CLI golden report all rest on
 * these numbers not moving.
 */

const context: CloudRequestContext = { correlationId: 'test' as never };

function range(start: string, end: string) {
  const created = DateRange.create(start, end);
  if (!created.ok) throw new Error('bad range');
  return created.value;
}

describe('capabilities', () => {
  it('reports that it bills nothing, so no caching is implied', () => {
    // A gateway that billed per request would make an uncached dashboard a cost
    // incident; saying so lets a host reason about it.
    expect(new SampleCostGateway().capabilities().billsPerRequest).toBe(false);
  });

  it('identifies itself as the AWS provider with a clearly offline name', () => {
    const capabilities = new SampleCostGateway().capabilities();

    expect(capabilities.provider).toBe(AWS);
    expect(capabilities.displayName).toMatch(/offline/i);
  });
});

describe('deterministic data', () => {
  it('returns the current period for a range ending today', async () => {
    const gateway = new SampleCostGateway('2026-08-12');
    const result = await gateway.query(
      {
        period: range('2026-08-05', '2026-08-12'),
        granularity: 'total',
        metric: 'actual',
        groupBy: ['service'],
      },
      context,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const ec2 = result.value.entries.find((entry) =>
      entry.dimensions['service']?.includes('Elastic Compute Cloud'),
    );
    expect(ec2?.amount.toDecimalString()).toBe('412.604182375');
  });

  it('returns the previous period for an earlier range', async () => {
    // The split is what makes week-over-week movement genuinely computed rather
    // than fabricated: two ranges must return two different data sets.
    const gateway = new SampleCostGateway('2026-08-12');
    const result = await gateway.query(
      {
        period: range('2026-07-29', '2026-08-05'),
        granularity: 'total',
        metric: 'actual',
        groupBy: ['service'],
      },
      context,
    );

    if (!result.ok) throw new Error('query failed');

    const ec2 = result.value.entries.find((entry) =>
      entry.dimensions['service']?.includes('Elastic Compute Cloud'),
    );
    expect(ec2?.amount.toDecimalString()).toBe('326.4');
  });

  it('carries sub-cent precision, exercising the exact Money path', async () => {
    const gateway = new SampleCostGateway('2026-08-12');
    const result = await gateway.query(
      {
        period: range('2026-08-05', '2026-08-12'),
        granularity: 'total',
        metric: 'actual',
        groupBy: ['service'],
      },
      context,
    );

    if (!result.ok) throw new Error('query failed');

    // A float would have lost this long ago.
    const tiny = result.value.entries.find((entry) =>
      entry.dimensions['service']?.includes('EventBridge'),
    );
    expect(tiny?.amount.toDecimalString()).toBe('0.0000000123');
  });

  it('reports no requests billed and nothing estimated', async () => {
    const gateway = new SampleCostGateway('2026-08-12');
    const result = await gateway.query(
      {
        period: range('2026-08-05', '2026-08-12'),
        granularity: 'total',
        metric: 'actual',
        groupBy: ['service'],
      },
      context,
    );

    if (!result.ok) throw new Error('query failed');

    expect(result.value.metadata).toMatchObject({
      provider: AWS,
      requestCount: 0,
      truncated: false,
      containsEstimates: false,
    });
    expect(result.value.currency).toBe('USD');
  });

  it('returns the same answer every time, which every baseline depends on', async () => {
    const gateway = new SampleCostGateway('2026-08-12');
    const query = {
      period: range('2026-08-05', '2026-08-12'),
      granularity: 'total' as const,
      metric: 'actual' as const,
      groupBy: ['service'] as const,
    };

    const first = await gateway.query(query, context);
    const second = await gateway.query(query, context);

    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it('echoes the requested period and granularity rather than inventing one', async () => {
    const gateway = new SampleCostGateway('2026-08-12');
    const period = range('2026-08-05', '2026-08-12');

    const result = await gateway.query(
      { period, granularity: 'daily', metric: 'amortized', groupBy: ['service'] },
      context,
    );

    if (!result.ok) throw new Error('query failed');
    expect(result.value.period).toEqual(period);
    expect(result.value.granularity).toBe('daily');
    expect(result.value.metric).toBe('amortized');
  });
});

describe('the configurable failure mode', () => {
  it('fails only for the period length it was told to fail for', async () => {
    // Exists so a dashboard's "one widget failed" state can be photographed
    // against the real error path rather than a mock. It must therefore be
    // precise: failing everything would prove nothing about isolation.
    const gateway = new SampleCostGateway('2026-08-12', 30);

    const thirty = await gateway.query(
      {
        period: range('2026-07-13', '2026-08-12'),
        granularity: 'total',
        metric: 'actual',
        groupBy: ['service'],
      },
      context,
    );
    const seven = await gateway.query(
      {
        period: range('2026-08-05', '2026-08-12'),
        granularity: 'total',
        metric: 'actual',
        groupBy: ['service'],
      },
      context,
    );

    expect(thirty.ok).toBe(false);
    expect(seven.ok).toBe(true);
  });

  it('never fails when no failure length was configured', async () => {
    const gateway = new SampleCostGateway('2026-08-12');

    const result = await gateway.query(
      {
        period: range('2026-07-13', '2026-08-12'),
        granularity: 'total',
        metric: 'actual',
        groupBy: ['service'],
      },
      context,
    );

    expect(result.ok).toBe(true);
  });
});
