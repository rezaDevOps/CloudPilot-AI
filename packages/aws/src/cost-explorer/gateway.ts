import {
  AWS,
  type CloudRequestContext,
  type CostCapabilities,
  type CostEntry,
  type CostGatewayPort,
  type CostQuery,
  type CostSeries,
  type ProviderId,
} from '@cloudpilot/cloud';
import type { PortResult } from '@cloudpilot/kernel';
import { ValidationError, err, ok, type CloudPilotError, type Money } from '@cloudpilot/shared';
import type { CurrencyCode, Result } from '@cloudpilot/types';

import type { AwsRequestExecutor, RequestBudget } from '../internal/execute.js';
import {
  toAwsFilter,
  toAwsGranularity,
  toAwsGroupBy,
  toAwsMetric,
  toDateRange,
  toMoney,
  toNeutralDimensions,
} from './mapper.js';

/**
 * The minimal shape this gateway needs from the SDK client.
 *
 * Declared structurally rather than importing `CostExplorerClient`, so the
 * gateway is unit-testable with a plain object and the SDK's type surface stays
 * confined to the composition helper that constructs the real client.
 */
export type CostExplorerSendFn = (input: CostExplorerRequest) => Promise<CostExplorerResponse>;

/** Internal request shape. Never exported from the package. */
interface CostExplorerRequest {
  readonly TimePeriod: { readonly Start: string; readonly End: string };
  readonly Granularity: string;
  readonly Metrics: readonly string[];
  readonly GroupBy?: readonly { readonly Type: string; readonly Key: string }[];
  readonly Filter?: unknown;
  readonly NextPageToken?: string;
}

/**
 * Internal response shape. Never exported from the package.
 *
 * Optional members are written `?: T | undefined` rather than `?: T` so the
 * SDK output type is assignable under `exactOptionalPropertyTypes`. Writing
 * the narrower form would have forced a blanket cast here, which would defeat
 * the point of describing the shape at all.
 */
interface CostExplorerResponse {
  readonly ResultsByTime?:
    | readonly {
        readonly TimePeriod?:
          { readonly Start?: string | undefined; readonly End?: string | undefined } | undefined;
        readonly Total?:
          | Readonly<
              Record<
                string,
                { readonly Amount?: string | undefined; readonly Unit?: string | undefined }
              >
            >
          | undefined;
        readonly Groups?:
          | readonly {
              readonly Keys?: readonly string[] | undefined;
              readonly Metrics?:
                | Readonly<
                    Record<
                      string,
                      { readonly Amount?: string | undefined; readonly Unit?: string | undefined }
                    >
                  >
                | undefined;
            }[]
          | undefined;
        readonly Estimated?: boolean | undefined;
      }[]
    | undefined;
  readonly NextPageToken?: string | undefined;
}

export interface CostExplorerGatewayOptions {
  readonly executor: AwsRequestExecutor;
  readonly send: CostExplorerSendFn;
  /**
   * Ceiling on pages drained for one query.
   *
   * A guard against an unbounded loop on a pathological result set, and a cost
   * guard: each page is a billable request.
   */
  readonly maxPages?: number;
  /** Default request budget when the caller supplies none. */
  readonly defaultMaxRequests?: number;
}

const DEFAULT_MAX_PAGES = 20;
const DEFAULT_MAX_REQUESTS = 25;

/**
 * AWS Cost Explorer, behind the neutral cost contract.
 *
 * Pagination is drained here rather than exposed, because a page token is an
 * AWS concept: surfacing it would couple every caller to this provider and make
 * an Azure implementation impossible to substitute. The cost of that decision
 * is bounded by `maxPages` and by the request budget, and a query stopped early
 * reports `truncated: true` rather than pretending to be complete.
 */
export class AwsCostExplorerGateway implements CostGatewayPort {
  public readonly provider: ProviderId = AWS;

  readonly #executor: AwsRequestExecutor;
  readonly #send: CostExplorerSendFn;
  readonly #maxPages: number;
  readonly #defaultMaxRequests: number;

  public constructor(options: CostExplorerGatewayOptions) {
    this.#executor = options.executor;
    this.#send = options.send;
    this.#maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    this.#defaultMaxRequests = options.defaultMaxRequests ?? DEFAULT_MAX_REQUESTS;
  }

  public capabilities(): CostCapabilities {
    return {
      provider: AWS,
      displayName: 'AWS Cost Explorer',
      metrics: ['actual', 'amortized', 'blended', 'netAmortized'],
      granularities: ['daily', 'monthly', 'total'],
      dimensions: ['service', 'region', 'account', 'resource', 'usageType', 'operation'],
      supportsTagGrouping: true,
      // $0.01 per request. Callers use this to decide whether to cache.
      billsPerRequest: true,
    };
  }

  public async query(query: CostQuery, context: CloudRequestContext): PortResult<CostSeries> {
    const groupBy = toAwsGroupBy(query.groupBy);
    if (!groupBy.ok) return groupBy;

    const filter = toAwsFilter(query.filter);
    if (!filter.ok) return filter;

    const metricName = toAwsMetric(query.metric);
    const budget: RequestBudget = {
      consumed: 0,
      limit: context.maxRequests ?? this.#defaultMaxRequests,
    };

    const entries: CostEntry[] = [];
    let currency: CurrencyCode | undefined;
    let containsEstimates = false;
    let truncated = false;
    let pageToken: string | undefined;
    let page = 0;

    do {
      if (page >= this.#maxPages) {
        truncated = true;
        break;
      }

      const request: CostExplorerRequest = {
        TimePeriod: { Start: query.period.start, End: query.period.end },
        Granularity: toAwsGranularity(query.granularity),
        Metrics: [metricName],
        ...(groupBy.value.length > 0 ? { GroupBy: groupBy.value } : {}),
        ...(filter.value === undefined ? {} : { Filter: filter.value }),
        ...(pageToken === undefined ? {} : { NextPageToken: pageToken }),
      };

      const response = await this.#executor.execute<CostExplorerResponse>({
        service: 'ce',
        operation: 'GetCostAndUsage',
        context,
        budget,
        send: () => this.#send(request),
        // Only the first page participates in coalescing: subsequent pages
        // depend on a token unique to this query's cursor, so sharing them
        // between callers would interleave two cursors.
        ...(page === 0 && context.idempotencyKey !== undefined
          ? { coalesceKey: `ce:GetCostAndUsage:${context.idempotencyKey}` }
          : {}),
      });

      if (!response.ok) {
        // A budget exhausted mid-drain yields a partial but honest series
        // rather than discarding pages already paid for.
        if (response.error.code === 'BUDGET_EXCEEDED' && entries.length > 0) {
          truncated = true;
          break;
        }
        return err(response.error);
      }

      const extracted = this.#extractEntries(response.value, query, metricName, currency);
      if (!extracted.ok) return extracted;

      entries.push(...extracted.value.entries);
      currency = extracted.value.currency ?? currency;
      containsEstimates = containsEstimates || extracted.value.containsEstimates;

      pageToken = response.value.NextPageToken;
      page += 1;
    } while (pageToken !== undefined && pageToken.length > 0);

    if (pageToken !== undefined && pageToken.length > 0) truncated = true;

    return ok({
      period: query.period,
      granularity: query.granularity,
      metric: query.metric,
      // An empty result still needs a currency; USD is Cost Explorer's
      // reporting default and the only value it returns for an empty set.
      currency: currency ?? ('USD' as CurrencyCode),
      entries: query.granularity === 'total' ? foldToTotal(entries, query) : entries,
      metadata: {
        provider: AWS,
        requestCount: budget.consumed,
        truncated,
        containsEstimates,
      },
    });
  }

  #extractEntries(
    response: CostExplorerResponse,
    query: CostQuery,
    metricName: string,
    knownCurrency: CurrencyCode | undefined,
  ): Result<
    { entries: CostEntry[]; currency: CurrencyCode | undefined; containsEstimates: boolean },
    CloudPilotError
  > {
    const entries: CostEntry[] = [];
    let currency = knownCurrency;
    let containsEstimates = false;

    for (const result of response.ResultsByTime ?? []) {
      const period = toDateRange(result.TimePeriod?.Start, result.TimePeriod?.End);
      if (!period.ok) return period;

      const estimated = result.Estimated === true;
      containsEstimates = containsEstimates || estimated;

      const groups = result.Groups ?? [];

      if (groups.length === 0) {
        const total = result.Total?.[metricName];
        // A bucket with no groups and no total is a legitimately empty period,
        // not an error — a day with zero spend returns exactly this.
        if (total === undefined) continue;

        const amount = toMoney(total.Amount, total.Unit);
        if (!amount.ok) return amount;

        const check = ensureSingleCurrency(currency, amount.value);
        if (!check.ok) return check;
        currency = check.value;

        entries.push({ period: period.value, dimensions: {}, amount: amount.value, estimated });
        continue;
      }

      for (const group of groups) {
        const metric = group.Metrics?.[metricName];
        if (metric === undefined) continue;

        const amount = toMoney(metric.Amount, metric.Unit);
        if (!amount.ok) return amount;

        const check = ensureSingleCurrency(currency, amount.value);
        if (!check.ok) return check;
        currency = check.value;

        entries.push({
          period: period.value,
          dimensions: toNeutralDimensions(group.Keys ?? [], query.groupBy),
          amount: amount.value,
          estimated,
        });
      }
    }

    return ok({ entries, currency, containsEstimates });
  }
}

/**
 * Rejects a series that mixes currencies.
 *
 * Summing across currencies would produce a number that is not any real amount.
 * Failing is the only correct response — a caller that genuinely wants
 * multi-currency data must query per currency.
 */
function ensureSingleCurrency(
  current: CurrencyCode | undefined,
  amount: Money,
): Result<CurrencyCode, ValidationError> {
  if (current === undefined) return ok(amount.currency);
  if (current === amount.currency) return ok(current);

  return err(
    new ValidationError('Cost Explorer returned mixed currencies in one series', {
      context: { expected: current, received: amount.currency },
    }),
  );
}

/**
 * Collapses buckets into one, for `granularity: 'total'`.
 *
 * Cost Explorer has no TOTAL granularity, so the adapter requests MONTHLY and
 * folds the result. Doing this here rather than in the caller is what keeps
 * `total` a genuinely portable concept.
 */
function foldToTotal(entries: readonly CostEntry[], query: CostQuery): readonly CostEntry[] {
  const byDimensions = new Map<string, CostEntry>();

  for (const entry of entries) {
    const key = JSON.stringify(entry.dimensions);
    const existing = byDimensions.get(key);

    byDimensions.set(
      key,
      existing === undefined
        ? { ...entry, period: query.period }
        : {
            period: query.period,
            dimensions: entry.dimensions,
            amount: existing.amount.add(entry.amount),
            estimated: existing.estimated || entry.estimated,
          },
    );
  }

  return [...byDimensions.values()];
}
