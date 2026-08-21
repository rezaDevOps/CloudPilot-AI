import { describe, expect, it } from 'vitest';

import {
  toAwsFilter,
  toAwsGranularity,
  toAwsGroupBy,
  toAwsMetric,
  toDateRange,
  toMoney,
  toNeutralDimensionName,
  toNeutralDimensions,
} from './mapper.js';

describe('metric translation', () => {
  it.each([
    ['actual', 'UnblendedCost'],
    ['amortized', 'AmortizedCost'],
    ['blended', 'BlendedCost'],
    ['netAmortized', 'NetAmortizedCost'],
  ] as const)('maps %s to %s', (neutral, aws) => {
    expect(toAwsMetric(neutral)).toBe(aws);
  });
});

describe('granularity translation', () => {
  it('maps daily and monthly directly', () => {
    expect(toAwsGranularity('daily')).toBe('DAILY');
    expect(toAwsGranularity('monthly')).toBe('MONTHLY');
  });

  it('requests MONTHLY for total, which AWS has no granularity for', () => {
    // The gateway folds the buckets afterwards, which is what makes `total` a
    // genuinely portable concept rather than an AWS capability.
    expect(toAwsGranularity('total')).toBe('MONTHLY');
  });
});

describe('group-by translation', () => {
  it('maps standard dimensions', () => {
    const result = toAwsGroupBy(['service', 'account']);

    expect(result.ok && result.value).toEqual([
      { Type: 'DIMENSION', Key: 'SERVICE' },
      { Type: 'DIMENSION', Key: 'LINKED_ACCOUNT' },
    ]);
  });

  it('maps a tag dimension', () => {
    const result = toAwsGroupBy(['tag:Team']);
    expect(result.ok && result.value).toEqual([{ Type: 'TAG', Key: 'Team' }]);
  });

  it('rejects a tag dimension with no key', () => {
    // `tag:` satisfies the `tag:${string}` template type at compile time
    // because the empty string is a valid substitution, so the guard has to
    // exist at runtime.
    expect(toAwsGroupBy(['tag:']).ok).toBe(false);
  });

  it('rejects a dimension AWS cannot group by', () => {
    // Failing beats silently dropping it: a report grouped by something the
    // caller did not ask for still looks like a valid answer.
    expect(toAwsGroupBy(['nonsense' as never]).ok).toBe(false);
  });

  it('rejects more than two groupings', () => {
    const result = toAwsGroupBy(['service', 'region', 'account']);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.context).toMatchObject({ requested: 3 });
  });

  it('accepts an empty grouping', () => {
    expect(toAwsGroupBy([]).ok).toBe(true);
  });
});

describe('filter translation', () => {
  it('returns undefined for no filter', () => {
    const result = toAwsFilter(undefined);
    expect(result.ok && result.value).toBeUndefined();
  });

  it('returns undefined for an empty filter', () => {
    const result = toAwsFilter({});
    expect(result.ok && result.value).toBeUndefined();
  });

  it('emits a bare clause for a single include', () => {
    const result = toAwsFilter({ include: { service: ['AmazonEC2'] } });

    expect(result.ok && result.value).toEqual({
      Dimensions: { Key: 'SERVICE', Values: ['AmazonEC2'] },
    });
  });

  it('wraps an exclude in Not', () => {
    const result = toAwsFilter({ exclude: { region: ['us-east-1'] } });

    expect(result.ok && result.value).toEqual({
      Not: { Dimensions: { Key: 'REGION', Values: ['us-east-1'] } },
    });
  });

  it('combines multiple clauses with And', () => {
    const result = toAwsFilter({
      include: { service: ['AmazonEC2'], region: ['eu-west-1'] },
    });

    expect(result.ok && result.value).toHaveProperty('And');
  });

  it('maps a tag filter', () => {
    const result = toAwsFilter({ include: { 'tag:Team': ['platform'] } });

    expect(result.ok && result.value).toEqual({
      Tags: { Key: 'Team', Values: ['platform'] },
    });
  });

  it('rejects an empty value list, which would match nothing silently', () => {
    expect(toAwsFilter({ include: { service: [] } }).ok).toBe(false);
  });

  it('rejects an unsupported filter dimension', () => {
    expect(toAwsFilter({ include: { nonsense: ['x'] } }).ok).toBe(false);
  });
});

describe('dimension recovery', () => {
  it('labels positional keys using the requested dimensions', () => {
    expect(toNeutralDimensions(['AmazonEC2', 'eu-west-1'], ['service', 'region'])).toEqual({
      service: 'AmazonEC2',
      region: 'eu-west-1',
    });
  });

  it('ignores keys beyond what was requested', () => {
    expect(toNeutralDimensions(['AmazonEC2'], ['service', 'region'])).toEqual({
      service: 'AmazonEC2',
    });
  });

  it('strips the tag key prefix', () => {
    expect(toNeutralDimensions(['Team$platform'], ['tag:Team'])).toEqual({
      'tag:Team': 'platform',
    });
  });

  it('keeps an untagged value as empty rather than dropping the entry', () => {
    expect(toNeutralDimensions(['Team$'], ['tag:Team'])).toEqual({ 'tag:Team': '' });
  });

  it('handles a tag value with no separator', () => {
    expect(toNeutralDimensions(['bare'], ['tag:Team'])).toEqual({ 'tag:Team': 'bare' });
  });

  it('reverses an AWS dimension key to its neutral name', () => {
    expect(toNeutralDimensionName('LINKED_ACCOUNT')).toBe('account');
    expect(toNeutralDimensionName('UNKNOWN_KEY')).toBeUndefined();
  });
});

describe('money parsing', () => {
  it('parses an exact decimal string', () => {
    const result = toMoney('12.3456789012', 'USD');
    expect(result.ok && result.value.toDecimalString()).toBe('12.3456789012');
  });

  it('rejects a missing amount', () => {
    expect(toMoney(undefined, 'USD').ok).toBe(false);
  });

  it('rejects a missing currency unit', () => {
    expect(toMoney('1.00', undefined).ok).toBe(false);
  });

  it('rejects a malformed amount', () => {
    expect(toMoney('not-a-number', 'USD').ok).toBe(false);
  });
});

describe('period parsing', () => {
  it('treats the AWS End as exclusive, matching DateRange', () => {
    const result = toDateRange('2026-07-28', '2026-08-04');

    expect(result.ok && result.value.lengthInDays).toBe(7);
    expect(result.ok && result.value.end).toBe('2026-08-04');
  });

  it('rejects an incomplete period', () => {
    expect(toDateRange(undefined, '2026-08-04').ok).toBe(false);
    expect(toDateRange('2026-07-28', undefined).ok).toBe(false);
  });

  it('rejects an inverted period', () => {
    expect(toDateRange('2026-08-04', '2026-07-28').ok).toBe(false);
  });
});
