import { z } from 'zod';

import type { CostDimension, CostGranularity, CostMetric } from './types.js';

/**
 * Runtime counterparts to the neutral cost vocabulary.
 *
 * The type-level unions cannot be enumerated at runtime, yet three consumers
 * need to: a provider adapter validating an incoming query, the MCP layer
 * deriving a tool's JSON Schema, and a CLI producing `--help`. Declaring the
 * values once here keeps those three from drifting apart, and pinning them in a
 * test makes adding a member a deliberate, reviewable act rather than a silent
 * widening of a cross-provider contract.
 */

export const COST_METRICS = ['actual', 'amortized', 'blended', 'netAmortized'] as const;

export const COST_GRANULARITIES = ['daily', 'monthly', 'total'] as const;

/** Excludes the `tag:` form, which is open-ended and validated separately. */
export const COST_DIMENSIONS = [
  'service',
  'region',
  'account',
  'resource',
  'usageType',
  'operation',
] as const;

const TAG_DIMENSION = /^tag:.+$/;

export const costMetricSchema: z.ZodType<CostMetric> = z.enum(COST_METRICS);

export const costGranularitySchema: z.ZodType<CostGranularity> = z.enum(COST_GRANULARITIES);

export const costDimensionSchema: z.ZodType<CostDimension> = z.union([
  z.enum(COST_DIMENSIONS),
  z.string().regex(TAG_DIMENSION, 'Tag dimensions must be written as `tag:<key>`'),
]) as z.ZodType<CostDimension>;

export const costFilterSchema = z.object({
  include: z.record(z.string(), z.array(z.string()).min(1)).optional(),
  exclude: z.record(z.string(), z.array(z.string()).min(1)).optional(),
});

/**
 * Schema for the wire form of a query.
 *
 * `period` is expressed as two ISO dates rather than a `DateRange`, because a
 * value object cannot cross a transport boundary. Adapters reconstruct the
 * range, which also re-validates the half-open invariant on the way in.
 */
export const costQueryWireSchema = z.object({
  start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD'),
  /** Exclusive, matching `DateRange` and every cost API. */
  end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD'),
  granularity: costGranularitySchema,
  metric: costMetricSchema,
  groupBy: z.array(costDimensionSchema).default([]),
  filter: costFilterSchema.optional(),
});

export type CostQueryWire = z.infer<typeof costQueryWireSchema>;

/** True when a dimension is the open-ended tag form. */
export function isTagDimension(dimension: string): boolean {
  return TAG_DIMENSION.test(dimension);
}

/** Extracts the key from a `tag:<key>` dimension. */
export function tagKeyOf(dimension: string): string | undefined {
  return isTagDimension(dimension) ? dimension.slice('tag:'.length) : undefined;
}
