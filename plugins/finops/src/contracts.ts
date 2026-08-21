import { z } from 'zod';

/**
 * The operation contracts this plugin publishes.
 *
 * Extracted from `plugin.ts` when the widget projections arrived: a projection
 * needs the output type, `plugin.ts` needs the projections, and a module cannot
 * be both. Their own file also says something true — these schemas *are* the
 * plugin's public surface, and every consumer, transport and test sees the same
 * definition.
 */

export const weeklyReportInput = z.object({
  endingOn: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe('Exclusive end of the period. Defaults to today.'),
  days: z.number().int().positive().max(92).default(7).describe('Length of the period in days'),
  compareToPrevious: z
    .boolean()
    .default(true)
    .describe('Include week-over-week movement against the preceding period'),
  includeSummary: z.boolean().default(true).describe('Generate the AI narrative'),
});

/**
 * The granular cost tool.
 *
 * Exposed over MCP only. It is what an agent — or a CLI running without
 * credentials — calls to reach cost data, so the process holding cloud
 * credentials stays the only one that talks to a provider.
 */
export const costQueryInput = z.object({
  start: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .describe('Inclusive start date'),
  end: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .describe('Exclusive end date'),
});

export const costQueryOutput = z.object({
  currency: z.string(),
  containsEstimates: z.boolean(),
  services: z.array(
    z.object({
      service: z.string(),
      // An exact decimal string, never a JSON number: a double would discard
      // precision before the caller could reconstruct Money from it.
      amount: z.string(),
    }),
  ),
});

/**
 * Per-service spend, as the report already ranked it.
 *
 * Amounts are exact decimal strings, never JSON numbers: a double would discard
 * the precision `Money` exists to preserve, and this DTO is the only thing that
 * crosses the operation boundary.
 */
export const serviceLineOutput = z.object({
  service: z.string(),
  amount: z.string(),
  rank: z.number().int().positive(),
  /** Fraction of the report total, in [0, 1]. */
  shareOfTotal: z.number(),
});

export const deltaLineOutput = z.object({
  service: z.string(),
  previous: z.string(),
  current: z.string(),
  absoluteChange: z.string(),
  /** Null when the previous period was zero — "new" is the finding, not infinity. */
  relativeChange: z.number().nullable(),
  isNew: z.boolean(),
});

export const weeklyReportOutput = z.object({
  period: z.object({ start: z.string(), end: z.string() }),
  currency: z.string(),
  total: z.string(),
  serviceCount: z.number(),
  containsEstimates: z.boolean(),
  /**
   * The rows and movements the domain already computed.
   *
   * Added when the web dashboard arrived: the Markdown carried them, so any
   * client that wanted the numbers had to parse prose. Exposing what was already
   * calculated is contract completeness, not new behaviour — and it is what lets
   * the table, chart and delta widgets exist without a second operation.
   */
  services: z.array(serviceLineOutput),
  deltas: z.array(deltaLineOutput),
  markdown: z.string(),
  summary: z.string().optional(),
  promptVersion: z.number().optional(),
});

export type WeeklyReportOutput = z.infer<typeof weeklyReportOutput>;
