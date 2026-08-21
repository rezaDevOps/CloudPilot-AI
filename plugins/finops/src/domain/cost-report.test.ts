import { DateRange, Money } from '@cloudpilot/shared';
import { describe, expect, it } from 'vitest';

import {
  buildCostReport,
  computeCostDeltas,
  largestIncreases,
  rankServicesBySpend,
  topServices,
  totalSpend,
  type ServiceCost,
} from './cost-report.js';

/**
 * Domain tests.
 *
 * Not a single mock. The domain has no I/O and no ports, so every one of these
 * is a direct assertion on business behaviour — the payoff of keeping the layer
 * pure.
 */

function usd(amount: string): Money {
  const money = Money.fromDecimalString(amount, 'USD');
  if (!money.ok) throw new Error(`bad fixture: ${amount}`);
  return money.value;
}

function cost(service: string, amount: string): ServiceCost {
  return { service, amount: usd(amount) };
}

function period(): DateRange {
  const range = DateRange.create('2026-07-28', '2026-08-04');
  if (!range.ok) throw new Error('bad fixture');
  return range.value;
}

describe('totalSpend', () => {
  it('sums exactly, without floating-point drift', () => {
    const total = totalSpend([cost('a', '0.1'), cost('b', '0.2')], 'USD');
    expect(total.ok && total.value.toDecimalString()).toBe('0.3');
  });

  it('returns a correctly denominated zero for no services', () => {
    const total = totalSpend([], 'EUR');
    expect(total.ok && total.value.isZero()).toBe(true);
    expect(total.ok && total.value.currency).toBe('EUR');
  });

  it('preserves sub-cent precision from the provider', () => {
    const total = totalSpend([cost('a', '0.0000000123')], 'USD');
    expect(total.ok && total.value.toDecimalString()).toBe('0.0000000123');
  });
});

describe('rankServicesBySpend', () => {
  it('ranks descending by spend', () => {
    const ranked = rankServicesBySpend(
      [cost('small', '10'), cost('large', '100'), cost('medium', '50')],
      usd('160'),
    );

    expect(ranked.map((entry) => entry.service)).toEqual(['large', 'medium', 'small']);
    expect(ranked.map((entry) => entry.rank)).toEqual([1, 2, 3]);
  });

  it('breaks ties by service name, so ordering is stable across runs', () => {
    // A report whose rows shuffle between runs with identical data cannot be
    // diffed, and week-over-week diffing is the main use.
    const first = rankServicesBySpend([cost('zeta', '10'), cost('alpha', '10')], usd('20'));
    const second = rankServicesBySpend([cost('alpha', '10'), cost('zeta', '10')], usd('20'));

    expect(first.map((entry) => entry.service)).toEqual(['alpha', 'zeta']);
    expect(first.map((entry) => entry.service)).toEqual(second.map((entry) => entry.service));
  });

  it('computes share of total', () => {
    const ranked = rankServicesBySpend([cost('a', '25'), cost('b', '75')], usd('100'));

    expect(ranked[0]?.shareOfTotal).toBeCloseTo(0.75, 10);
    expect(ranked[1]?.shareOfTotal).toBeCloseTo(0.25, 10);
  });

  it('reports zero share against a zero total rather than NaN', () => {
    const ranked = rankServicesBySpend([cost('a', '0')], usd('0'));
    expect(ranked[0]?.shareOfTotal).toBe(0);
  });

  it('does not mutate its input', () => {
    const input = [cost('b', '1'), cost('a', '2')];
    rankServicesBySpend(input, usd('3'));

    expect(input.map((entry) => entry.service)).toEqual(['b', 'a']);
  });
});

describe('computeCostDeltas', () => {
  it('computes absolute and relative change', () => {
    const deltas = computeCostDeltas([cost('ec2', '150')], [cost('ec2', '100')], 'USD');
    const ec2 = deltas.ok ? deltas.value[0] : undefined;

    expect(ec2?.absoluteChange.toDecimalString()).toBe('50');
    expect(ec2?.relativeChange).toBeCloseTo(0.5, 10);
    expect(ec2?.isNew).toBe(false);
  });

  it('marks a service with no previous spend as new', () => {
    const deltas = computeCostDeltas([cost('lambda', '9')], [], 'USD');
    const lambda = deltas.ok ? deltas.value[0] : undefined;

    expect(lambda?.isNew).toBe(true);
    // `null` rather than Infinity: "∞% increase" is noise where "new this
    // period" is the actual finding.
    expect(lambda?.relativeChange).toBeNull();
  });

  it('includes a service that disappeared, as a decrease', () => {
    const deltas = computeCostDeltas([], [cost('retired', '40')], 'USD');
    const retired = deltas.ok ? deltas.value[0] : undefined;

    expect(retired?.absoluteChange.toDecimalString()).toBe('-40');
    expect(retired?.isNew).toBe(false);
  });

  it('sorts by absolute increase, descending', () => {
    // "What went up" is the question a weekly report exists to answer.
    const deltas = computeCostDeltas(
      [cost('small', '11'), cost('big', '200'), cost('down', '5')],
      [cost('small', '10'), cost('big', '100'), cost('down', '50')],
      'USD',
    );

    expect(deltas.ok && deltas.value.map((delta) => delta.service)).toEqual([
      'big',
      'small',
      'down',
    ]);
  });

  it('rejects a comparison across currencies', () => {
    const eur = Money.fromDecimalString('10', 'EUR');
    if (!eur.ok) throw new Error('bad fixture');

    const deltas = computeCostDeltas(
      [{ service: 'ec2', amount: eur.value }],
      [cost('ec2', '10')],
      'USD',
    );

    expect(deltas.ok).toBe(false);
  });

  it('returns nothing when both periods are empty', () => {
    const deltas = computeCostDeltas([], [], 'USD');
    expect(deltas.ok && deltas.value).toEqual([]);
  });
});

describe('buildCostReport', () => {
  it('assembles totals, ranking and deltas', () => {
    const report = buildCostReport({
      period: period(),
      currency: 'USD',
      services: [cost('ec2', '100'), cost('s3', '50')],
      previousServices: [cost('ec2', '80'), cost('s3', '55')],
      containsEstimates: false,
    });

    expect(report.ok).toBe(true);
    if (!report.ok) return;

    expect(report.value.total.toDecimalString()).toBe('150');
    expect(report.value.services[0]?.service).toBe('ec2');
    expect(report.value.deltas).toHaveLength(2);
  });

  it('omits deltas when no comparison period was supplied', () => {
    const report = buildCostReport({
      period: period(),
      currency: 'USD',
      services: [cost('ec2', '100')],
      containsEstimates: false,
    });

    expect(report.ok && report.value.deltas).toEqual([]);
  });

  it('handles a period with no spend', () => {
    const report = buildCostReport({
      period: period(),
      currency: 'USD',
      services: [],
      containsEstimates: false,
    });

    expect(report.ok && report.value.total.isZero()).toBe(true);
    expect(report.ok && report.value.services).toEqual([]);
  });

  it('propagates the estimate flag', () => {
    const report = buildCostReport({
      period: period(),
      currency: 'USD',
      services: [cost('ec2', '1')],
      containsEstimates: true,
    });

    expect(report.ok && report.value.containsEstimates).toBe(true);
  });
});

describe('topServices and largestIncreases', () => {
  function reportWith(services: readonly ServiceCost[], previous: readonly ServiceCost[]) {
    const report = buildCostReport({
      period: period(),
      currency: 'USD',
      services,
      previousServices: previous,
      containsEstimates: false,
    });
    if (!report.ok) throw new Error('bad fixture');
    return report.value;
  }

  it('takes the highest-spending services', () => {
    const report = reportWith([cost('a', '30'), cost('b', '20'), cost('c', '10')], []);
    expect(topServices(report, 2).map((entry) => entry.service)).toEqual(['a', 'b']);
  });

  it('tolerates a limit larger than the list', () => {
    const report = reportWith([cost('a', '1')], []);
    expect(topServices(report, 99)).toHaveLength(1);
  });

  it('tolerates a negative limit', () => {
    const report = reportWith([cost('a', '1')], []);
    expect(topServices(report, -3)).toEqual([]);
  });

  it('returns only genuine increases', () => {
    // "Biggest increase: -$40" is a confusing way to report that nothing rose.
    const report = reportWith([cost('a', '5')], [cost('a', '50')]);
    expect(largestIncreases(report, 5)).toEqual([]);
  });

  it('limits the increases returned', () => {
    const report = reportWith(
      [cost('a', '30'), cost('b', '20')],
      [cost('a', '10'), cost('b', '10')],
    );

    expect(largestIncreases(report, 1)).toHaveLength(1);
  });
});
