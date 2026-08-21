import type { CostDimension, CostGranularity, CostMetric, CostQuery } from '@cloudpilot/cloud';
import { DateRange, Money, ValidationError, err, ok } from '@cloudpilot/shared';
import type { Result } from '@cloudpilot/types';

/**
 * Translation between the neutral cost model and Cost Explorer's vocabulary.
 *
 * All AWS-shaped strings live here. Nothing in this module is exported from the
 * package, so `SERVICE`, `UNBLENDED_COST` and friends cannot reach a caller.
 */

const METRIC_NAMES: Readonly<Record<CostMetric, string>> = {
  actual: 'UnblendedCost',
  amortized: 'AmortizedCost',
  blended: 'BlendedCost',
  netAmortized: 'NetAmortizedCost',
};

const GRANULARITY_NAMES: Readonly<Record<CostGranularity, string>> = {
  daily: 'DAILY',
  monthly: 'MONTHLY',
  // Cost Explorer has no TOTAL granularity; it is expressed by requesting
  // MONTHLY over the period and folding the buckets, or by omitting grouping.
  total: 'MONTHLY',
};

const DIMENSION_NAMES: Readonly<Record<string, string>> = {
  service: 'SERVICE',
  region: 'REGION',
  account: 'LINKED_ACCOUNT',
  resource: 'RESOURCE_ID',
  usageType: 'USAGE_TYPE',
  operation: 'OPERATION',
};

/** Reverses {@link DIMENSION_NAMES}, so responses can be keyed neutrally. */
const NEUTRAL_DIMENSIONS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(DIMENSION_NAMES).map(([neutral, aws]) => [aws, neutral]),
);

export function toAwsMetric(metric: CostMetric): string {
  return METRIC_NAMES[metric];
}

export function toAwsGranularity(granularity: CostGranularity): string {
  return GRANULARITY_NAMES[granularity];
}

export interface AwsGroupDefinition {
  readonly Type: string;
  readonly Key: string;
}

/**
 * Maps neutral grouping dimensions onto Cost Explorer `GroupDefinition`s.
 *
 * Fails rather than silently dropping an unmappable dimension: a report grouped
 * by something the caller did not ask for is worse than an error, because it
 * still looks like a valid answer.
 */
export function toAwsGroupBy(
  dimensions: readonly CostDimension[],
): Result<readonly AwsGroupDefinition[], ValidationError> {
  const groups: AwsGroupDefinition[] = [];

  for (const dimension of dimensions) {
    if (dimension.startsWith('tag:')) {
      const key = dimension.slice('tag:'.length);
      if (key.length === 0) {
        return err(new ValidationError('Tag dimension requires a key', { context: { dimension } }));
      }
      groups.push({ Type: 'TAG', Key: key });
      continue;
    }

    const awsKey = DIMENSION_NAMES[dimension];
    if (awsKey === undefined) {
      return err(
        new ValidationError('Dimension is not supported by AWS Cost Explorer', {
          context: { dimension },
        }),
      );
    }

    groups.push({ Type: 'DIMENSION', Key: awsKey });
  }

  // Cost Explorer permits at most two grouping dimensions per query.
  if (groups.length > 2) {
    return err(
      new ValidationError('AWS Cost Explorer supports at most two grouping dimensions', {
        context: { requested: groups.length },
      }),
    );
  }

  return ok(groups);
}

/**
 * Recovers neutral dimension values from a Cost Explorer group key.
 *
 * Group keys arrive positionally, matching the order of the request's
 * `GroupBy`, so the original query is required to label them.
 */
export function toNeutralDimensions(
  keys: readonly string[],
  requested: readonly CostDimension[],
): Readonly<Record<string, string>> {
  const dimensions: Record<string, string> = {};

  requested.forEach((dimension, index) => {
    const value = keys[index];
    if (value === undefined) return;

    // Tag groupings come back as `key$value`; an untagged resource yields
    // `key$`, which is meaningful and must not be dropped.
    if (dimension.startsWith('tag:')) {
      const separator = value.indexOf('$');
      dimensions[dimension] = separator === -1 ? value : value.slice(separator + 1);
      return;
    }

    dimensions[dimension] = value;
  });

  return dimensions;
}

/** Maps an AWS dimension key back to its neutral name, when one exists. */
export function toNeutralDimensionName(awsKey: string): string | undefined {
  return NEUTRAL_DIMENSIONS[awsKey];
}

export interface AwsFilterExpression {
  readonly And?: readonly AwsFilterExpression[];
  readonly Not?: AwsFilterExpression;
  readonly Dimensions?: { readonly Key: string; readonly Values: readonly string[] };
  readonly Tags?: { readonly Key: string; readonly Values: readonly string[] };
}

export function toAwsFilter(
  filter: CostQuery['filter'],
): Result<AwsFilterExpression | undefined, ValidationError> {
  if (filter === undefined) return ok(undefined);

  const clauses: AwsFilterExpression[] = [];

  for (const [dimension, values] of Object.entries(filter.include ?? {})) {
    const clause = toClause(dimension, values);
    if (!clause.ok) return clause;
    clauses.push(clause.value);
  }

  for (const [dimension, values] of Object.entries(filter.exclude ?? {})) {
    const clause = toClause(dimension, values);
    if (!clause.ok) return clause;
    clauses.push({ Not: clause.value });
  }

  if (clauses.length === 0) return ok(undefined);
  if (clauses.length === 1) return ok(clauses[0]);
  return ok({ And: clauses });
}

function toClause(
  dimension: string,
  values: readonly string[],
): Result<AwsFilterExpression, ValidationError> {
  if (values.length === 0) {
    return err(
      new ValidationError('Filter dimension requires at least one value', {
        context: { dimension },
      }),
    );
  }

  if (dimension.startsWith('tag:')) {
    return ok({ Tags: { Key: dimension.slice('tag:'.length), Values: values } });
  }

  const awsKey = DIMENSION_NAMES[dimension];
  if (awsKey === undefined) {
    return err(
      new ValidationError('Filter dimension is not supported by AWS Cost Explorer', {
        context: { dimension },
      }),
    );
  }

  return ok({ Dimensions: { Key: awsKey, Values: values } });
}

/**
 * Parses a Cost Explorer `MetricValue` into exact `Money`.
 *
 * Amounts arrive as decimal strings with up to ten fractional digits. Parsing
 * through `Number` would discard precision before any arithmetic happens, which
 * is why the string is handed to `Money` untouched.
 */
export function toMoney(
  amount: string | undefined,
  unit: string | undefined,
): Result<Money, ValidationError> {
  if (amount === undefined) {
    return err(new ValidationError('Cost Explorer returned a metric with no amount'));
  }
  if (unit === undefined) {
    return err(new ValidationError('Cost Explorer returned a metric with no currency unit'));
  }

  return Money.fromDecimalString(amount, unit);
}

/** Converts a Cost Explorer `TimePeriod` into a half-open `DateRange`. */
export function toDateRange(
  start: string | undefined,
  end: string | undefined,
): Result<DateRange, ValidationError> {
  if (start === undefined || end === undefined) {
    return err(
      new ValidationError('Cost Explorer returned a result with an incomplete time period'),
    );
  }

  // Cost Explorer's End is already exclusive, matching DateRange exactly.
  return DateRange.create(start, end);
}
