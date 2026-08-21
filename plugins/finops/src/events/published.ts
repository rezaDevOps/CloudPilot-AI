import type { DomainEvent } from '@cloudpilot/kernel';
import type { DateRange } from '@cloudpilot/shared';
import type { CorrelationId, Iso8601DateTime, PluginId } from '@cloudpilot/types';

/**
 * Events this plugin publishes.
 *
 * The payload is documented here for consumers, but no consumer imports this
 * file — that would be the compile-time coupling the plugin architecture
 * forbids. A subscriber declares its own Zod schema and validates at the
 * boundary, so this module is documentation and a producer-side helper, not a
 * shared contract.
 */

export const WEEKLY_REPORT_GENERATED = 'finops.weekly_report.generated';
export const WEEKLY_REPORT_GENERATED_VERSION = 1;

export interface WeeklyReportGeneratedPayload {
  readonly periodStart: string;
  readonly periodEnd: string;
  /** Exact decimal string, never a JSON number. */
  readonly total: string;
  readonly currency: string;
  readonly serviceCount: number;
}

export interface WeeklyReportGeneratedInput {
  readonly period: DateRange;
  readonly total: string;
  readonly currency: string;
  readonly serviceCount: number;
  readonly correlationId: CorrelationId;
  readonly occurredAt: Iso8601DateTime;
}

export function weeklyReportGeneratedEvent(input: WeeklyReportGeneratedInput): DomainEvent {
  return {
    name: WEEKLY_REPORT_GENERATED,
    version: WEEKLY_REPORT_GENERATED_VERSION,
    source: 'finops' as PluginId,
    occurredAt: input.occurredAt,
    correlationId: input.correlationId,
    payload: {
      periodStart: input.period.start,
      periodEnd: input.period.end,
      total: input.total,
      currency: input.currency,
      serviceCount: input.serviceCount,
    },
  };
}
