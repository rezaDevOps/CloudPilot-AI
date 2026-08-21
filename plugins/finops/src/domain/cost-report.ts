import { Money, ValidationError, err, ok } from '@cloudpilot/shared';
import type { DateRange } from '@cloudpilot/shared';
import type { CurrencyCode, Result } from '@cloudpilot/types';

/**
 * The FinOps domain.
 *
 * Pure: no I/O, no ports, no awareness that AWS or an LLM exist. Every function
 * here is total and deterministic, which is why the tests for this file need no
 * mocks at all — the property that makes a domain layer worth having.
 */

/** One service's spend over a period. */
export interface ServiceCost {
  readonly service: string;
  readonly amount: Money;
}

/** A service's spend alongside its share of the total. */
export interface RankedServiceCost extends ServiceCost {
  /** Rank by spend, 1 = highest. */
  readonly rank: number;
  /** Fraction of the report total, in [0, 1]. */
  readonly shareOfTotal: number;
}

/** How a service's spend moved between two periods. */
export interface CostDelta {
  readonly service: string;
  readonly current: Money;
  readonly previous: Money;
  /** Positive means spend increased. */
  readonly absoluteChange: Money;
  /**
   * Relative change, or `null` when the previous period was zero.
   *
   * `null` rather than `Infinity`: a service that appeared this week has no
   * meaningful percentage, and rendering "∞% increase" would be noise where
   * "new this period" is the actual finding.
   */
  readonly relativeChange: number | null;
  readonly isNew: boolean;
}

export interface CostReport {
  readonly period: DateRange;
  readonly currency: CurrencyCode;
  readonly total: Money;
  /** Ranked descending by spend. */
  readonly services: readonly RankedServiceCost[];
  /** Empty when no comparison period was supplied. */
  readonly deltas: readonly CostDelta[];
  readonly containsEstimates: boolean;
}

/**
 * Ranks services by spend, descending.
 *
 * Ties are broken by service name so the ordering is stable — a report whose
 * rows shuffle between runs with identical data is impossible to diff, and
 * week-over-week diffing is the main thing anyone does with these.
 */
export function rankServicesBySpend(
  services: readonly ServiceCost[],
  total: Money,
): readonly RankedServiceCost[] {
  return [...services]
    .sort((a, b) => {
      const bySpend = b.amount.compare(a.amount);
      return bySpend !== 0 ? bySpend : a.service.localeCompare(b.service);
    })
    .map((cost, index) => ({
      service: cost.service,
      amount: cost.amount,
      rank: index + 1,
      shareOfTotal: cost.amount.ratioTo(total),
    }));
}

/**
 * Sums service costs.
 *
 * `currency` is required rather than inferred from the first element so an
 * empty list still produces a correctly denominated zero.
 */
export function totalSpend(
  services: readonly ServiceCost[],
  currency: string,
): Result<Money, ValidationError> {
  return Money.sum(
    services.map((service) => service.amount),
    currency,
  );
}

/**
 * Compares two periods, service by service.
 *
 * Sorted by absolute increase, descending, because "what went up" is the
 * question a weekly report exists to answer. Services that disappeared appear
 * at the end as decreases.
 */
export function computeCostDeltas(
  current: readonly ServiceCost[],
  previous: readonly ServiceCost[],
  currency: string,
): Result<readonly CostDelta[], ValidationError> {
  const zero = Money.zero(currency);
  if (!zero.ok) return zero;

  const previousByService = new Map(previous.map((cost) => [cost.service, cost.amount]));
  const currentByService = new Map(current.map((cost) => [cost.service, cost.amount]));

  const services = new Set([...currentByService.keys(), ...previousByService.keys()]);
  const deltas: CostDelta[] = [];

  for (const service of services) {
    const currentAmount = currentByService.get(service) ?? zero.value;
    const previousAmount = previousByService.get(service) ?? zero.value;

    // Guard before comparing: mixed currencies throw rather than returning a
    // wrong number, and the caller deserves a typed failure instead.
    if (
      currentAmount.currency !== previousAmount.currency ||
      currentAmount.currency !== zero.value.currency
    ) {
      return err(
        new ValidationError('Cannot compare costs in different currencies', {
          context: { service, expected: zero.value.currency },
        }),
      );
    }

    const absoluteChange = currentAmount.subtract(previousAmount);

    deltas.push({
      service,
      current: currentAmount,
      previous: previousAmount,
      absoluteChange,
      relativeChange: previousAmount.isZero() ? null : absoluteChange.ratioTo(previousAmount.abs()),
      isNew: previousAmount.isZero() && !currentAmount.isZero(),
    });
  }

  return ok(
    deltas.sort((a, b) => {
      const byChange = b.absoluteChange.compare(a.absoluteChange);
      return byChange !== 0 ? byChange : a.service.localeCompare(b.service);
    }),
  );
}

export interface BuildReportInput {
  readonly period: DateRange;
  readonly currency: string;
  readonly services: readonly ServiceCost[];
  readonly previousServices?: readonly ServiceCost[];
  readonly containsEstimates: boolean;
}

/** Assembles a complete report. The domain's single entry point. */
export function buildCostReport(input: BuildReportInput): Result<CostReport, ValidationError> {
  const total = totalSpend(input.services, input.currency);
  if (!total.ok) return total;

  const deltas =
    input.previousServices === undefined
      ? ok([] as readonly CostDelta[])
      : computeCostDeltas(input.services, input.previousServices, input.currency);
  if (!deltas.ok) return deltas;

  return ok({
    period: input.period,
    currency: total.value.currency,
    total: total.value,
    services: rankServicesBySpend(input.services, total.value),
    deltas: deltas.value,
    containsEstimates: input.containsEstimates,
  });
}

/** The services worth drawing attention to. */
export function topServices(report: CostReport, limit: number): readonly RankedServiceCost[] {
  return report.services.slice(0, Math.max(0, limit));
}

/**
 * The largest increases.
 *
 * Filters to genuine increases rather than returning the head of a list that
 * may be entirely decreases — "biggest increase: -$40" is a confusing way to
 * report that nothing went up.
 */
export function largestIncreases(report: CostReport, limit: number): readonly CostDelta[] {
  return report.deltas
    .filter((delta) => delta.absoluteChange.isPositive())
    .slice(0, Math.max(0, limit));
}
