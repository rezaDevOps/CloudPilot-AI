import type { PortResult } from '@cloudpilot/kernel';
import type { DateRange } from '@cloudpilot/shared';

import type { CostReport, ServiceCost } from '../domain/cost-report.js';

/**
 * Ports the use case owns.
 *
 * Declared here, in the application layer, rather than in `infrastructure/`.
 * That is Dependency Inversion done properly: the consumer states what it
 * needs and adapters conform, so swapping the data source touches one binding
 * and no business logic.
 */

export interface CostDataQuery {
  readonly period: DateRange;
  /** Group by service. Kept explicit so a future report can group differently. */
  readonly groupBy: 'service';
}

export interface CostDataResult {
  readonly services: readonly ServiceCost[];
  readonly currency: string;
  /** Providers mark recent periods as estimated until billing finalises. */
  readonly containsEstimates: boolean;
}

/**
 * Where cost data comes from.
 *
 * Deliberately narrower than `CostGatewayPort`: this use case needs spend by
 * service for a period and nothing else. A port shaped to the caller's need
 * rather than the provider's capability is what lets two very different
 * adapters — a direct cloud gateway and an MCP tool call — satisfy it.
 */
export interface CostDataPort {
  fetch(query: CostDataQuery): PortResult<CostDataResult>;
}

/** Turns a report into prose. Implemented over `LLMPort`. */
export interface SummarizerPort {
  summarize(report: CostReport, markdown: string): PortResult<CostSummary>;
}

export interface CostSummary {
  /** The narrative an operator reads. */
  readonly text: string;
  /** Which prompt produced it, so an odd summary is traceable to its version. */
  readonly promptId: string;
  readonly promptVersion: number;
}

/** Renders a report for human consumption. */
export interface ReportRendererPort {
  render(report: CostReport): string;
}
