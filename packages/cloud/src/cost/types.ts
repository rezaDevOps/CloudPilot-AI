import type { DateRange, Money } from '@cloudpilot/shared';
import type { CurrencyCode } from '@cloudpilot/types';

import type { ProviderCapabilities, ProviderId } from '../provider.js';

/**
 * Time bucket for a cost series.
 *
 * `total` returns a single bucket spanning the whole period — every provider
 * supports it, and it avoids a caller summing daily rows itself.
 */
export type CostGranularity = 'daily' | 'monthly' | 'total';

/**
 * How cost is attributed.
 *
 * Names are provider-neutral and map onto each vendor's vocabulary:
 *
 * | Neutral | AWS | Azure |
 * | --- | --- | --- |
 * | `actual` | `UnblendedCost` | `ActualCost` |
 * | `amortized` | `AmortizedCost` | `AmortizedCost` |
 * | `blended` | `BlendedCost` | *unsupported* |
 * | `netAmortized` | `NetAmortizedCost` | *unsupported* |
 *
 * `amortized` is the right default for FinOps reporting: it spreads
 * reservation and savings-plan charges across the period they cover, so a
 * weekly report is not distorted by the day an annual commitment was billed.
 */
export type CostMetric = 'actual' | 'amortized' | 'blended' | 'netAmortized';

/**
 * A grouping axis.
 *
 * The `tag:` form is a template literal so arbitrary tag keys are expressible
 * without a separate discriminated union at every call site.
 */
export type CostDimension =
  'service' | 'region' | 'account' | 'resource' | 'usageType' | 'operation' | `tag:${string}`;

export interface CostFilter {
  /** Restrict to these dimension values, e.g. `{ service: ['AmazonEC2'] }`. */
  readonly include?: Readonly<Record<string, readonly string[]>>;
  readonly exclude?: Readonly<Record<string, readonly string[]>>;
}

export interface CostQuery {
  /** Half-open `[start, end)`, matching how every cost API defines a period. */
  readonly period: DateRange;
  readonly granularity: CostGranularity;
  readonly metric: CostMetric;
  /** Empty means "no grouping" — a single total per bucket. */
  readonly groupBy: readonly CostDimension[];
  readonly filter?: CostFilter;
}

/** One cost figure for one bucket and one combination of grouping values. */
export interface CostEntry {
  /** The bucket this entry covers, not the query period. */
  readonly period: DateRange;
  /** Grouping values, keyed by the requested dimension: `{ service: 'AmazonEC2' }`. */
  readonly dimensions: Readonly<Record<string, string>>;
  /** Exact. Never a float — see `Money`. */
  readonly amount: Money;
  /** Providers mark recent periods as estimated until billing finalises. */
  readonly estimated: boolean;
}

/**
 * Everything the caller needs to judge how much to trust the result, and what
 * it cost to obtain.
 */
export interface CostQueryMetadata {
  readonly provider: ProviderId;
  /** Billable provider requests consumed, including pagination and retries. */
  readonly requestCount: number;
  /** True when a request or page budget stopped the query before exhaustion. */
  readonly truncated: boolean;
  /** True when any entry is provider-estimated rather than final. */
  readonly containsEstimates: boolean;
}

export interface CostSeries {
  readonly period: DateRange;
  readonly granularity: CostGranularity;
  readonly metric: CostMetric;
  /**
   * Currency of every amount in `entries`.
   *
   * Hoisted to the series because mixing currencies within one result would
   * make the totals meaningless; an adapter fails rather than returning a mixed
   * series.
   */
  readonly currency: CurrencyCode;
  readonly entries: readonly CostEntry[];
  readonly metadata: CostQueryMetadata;
}

export interface CostCapabilities extends ProviderCapabilities {
  readonly metrics: readonly CostMetric[];
  readonly granularities: readonly CostGranularity[];
  readonly dimensions: readonly CostDimension[];
  readonly supportsTagGrouping: boolean;
  /** Whether the provider bills per API request, so callers know to cache. */
  readonly billsPerRequest: boolean;
}
