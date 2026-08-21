import { describe, expect, it } from 'vitest';

import {
  COST_DIMENSIONS,
  COST_GRANULARITIES,
  COST_METRICS,
  costDimensionSchema,
  costQueryWireSchema,
  isTagDimension,
  tagKeyOf,
} from './schemas.js';

describe('neutral vocabulary', () => {
  // These values are a cross-provider contract. Pinning them makes widening the
  // vocabulary a deliberate act: adding a metric that only one provider can
  // serve would otherwise slip through and fail at runtime on the others.
  it('pins the metric set', () => {
    expect([...COST_METRICS]).toEqual(['actual', 'amortized', 'blended', 'netAmortized']);
  });

  it('pins the granularity set', () => {
    expect([...COST_GRANULARITIES]).toEqual(['daily', 'monthly', 'total']);
  });

  it('pins the dimension set', () => {
    expect([...COST_DIMENSIONS]).toEqual([
      'service',
      'region',
      'account',
      'resource',
      'usageType',
      'operation',
    ]);
  });

  it('uses no vendor terminology', () => {
    // A leaked `UNBLENDED_COST` or `LINKED_ACCOUNT` here would mean the
    // abstraction had already failed.
    const vocabulary = [...COST_METRICS, ...COST_GRANULARITIES, ...COST_DIMENSIONS].join(' ');

    for (const vendorTerm of ['UNBLENDED', 'LINKED_ACCOUNT', 'BLENDED_COST', 'DAILY', 'SERVICE']) {
      expect(vocabulary).not.toContain(vendorTerm);
    }
  });
});

describe('costDimensionSchema', () => {
  it.each([...COST_DIMENSIONS])('accepts the standard dimension %s', (dimension) => {
    expect(costDimensionSchema.safeParse(dimension).success).toBe(true);
  });

  it('accepts an open-ended tag dimension', () => {
    expect(costDimensionSchema.safeParse('tag:CostCentre').success).toBe(true);
  });

  it('rejects a tag dimension with no key', () => {
    expect(costDimensionSchema.safeParse('tag:').success).toBe(false);
  });

  it('rejects an unknown dimension', () => {
    expect(costDimensionSchema.safeParse('nonsense').success).toBe(false);
  });
});

describe('tag helpers', () => {
  it('identifies the tag form', () => {
    expect(isTagDimension('tag:Team')).toBe(true);
    expect(isTagDimension('service')).toBe(false);
  });

  it('extracts the tag key', () => {
    expect(tagKeyOf('tag:Team')).toBe('Team');
  });

  it('returns undefined for a non-tag dimension', () => {
    expect(tagKeyOf('service')).toBeUndefined();
  });
});

describe('costQueryWireSchema', () => {
  const valid = {
    start: '2026-07-28',
    end: '2026-08-04',
    granularity: 'daily',
    metric: 'amortized',
    groupBy: ['service'],
  };

  it('accepts a well-formed query', () => {
    expect(costQueryWireSchema.safeParse(valid).success).toBe(true);
  });

  it('defaults groupBy to no grouping', () => {
    const parsed = costQueryWireSchema.safeParse({ ...valid, groupBy: undefined });
    expect(parsed.success && parsed.data.groupBy).toEqual([]);
  });

  it.each([
    ['2026-7-28', 'unpadded month'],
    ['28-07-2026', 'wrong order'],
    ['2026-07-28T00:00:00Z', 'datetime rather than date'],
  ])('rejects the start date %s (%s)', (start) => {
    expect(costQueryWireSchema.safeParse({ ...valid, start }).success).toBe(false);
  });

  it('rejects an unknown metric', () => {
    expect(costQueryWireSchema.safeParse({ ...valid, metric: 'UnblendedCost' }).success).toBe(
      false,
    );
  });

  it('rejects an empty filter value list, which would silently match nothing', () => {
    const parsed = costQueryWireSchema.safeParse({
      ...valid,
      filter: { include: { service: [] } },
    });
    expect(parsed.success).toBe(false);
  });

  it('accepts a populated filter', () => {
    const parsed = costQueryWireSchema.safeParse({
      ...valid,
      filter: { include: { service: ['AmazonEC2'] }, exclude: { region: ['us-east-1'] } },
    });
    expect(parsed.success).toBe(true);
  });
});
