/**
 * `@cloudpilot/plugin-finops` — the FinOps capability.
 *
 * Exports the pieces a composition root wires together. The plugin itself
 * depends only on the kernel, the agent layer, the neutral cloud contracts and
 * the shared kernel — never on a cloud SDK, a transport or a framework.
 */

export { createFinOpsPlugin, WEEKLY_REPORT_GENERATED } from './plugin.js';
export type { FinOpsPluginDependencies } from './plugin.js';

export { GenerateWeeklyCostReportUseCase } from './application/generate-weekly-report.js';
export type {
  GenerateWeeklyCostReportDependencies,
  GenerateWeeklyCostReportOptions,
  WeeklyCostReport,
} from './application/generate-weekly-report.js';

export type {
  CostDataPort,
  CostDataQuery,
  CostDataResult,
  CostSummary,
  ReportRendererPort,
  SummarizerPort,
} from './application/ports.js';

export {
  buildCostReport,
  computeCostDeltas,
  largestIncreases,
  rankServicesBySpend,
  topServices,
  totalSpend,
} from './domain/cost-report.js';
export type {
  CostDelta,
  CostReport,
  RankedServiceCost,
  ServiceCost,
} from './domain/cost-report.js';

export { GatewayCostDataAdapter, McpCostDataAdapter } from './infrastructure/cost-data.js';
export { MarkdownReportRenderer } from './infrastructure/markdown-renderer.js';
export type { MarkdownRendererOptions } from './infrastructure/markdown-renderer.js';
export { LlmSummarizer } from './infrastructure/summarizer.js';
export type { LlmSummarizerOptions } from './infrastructure/summarizer.js';

export { weeklyReportGeneratedEvent, WEEKLY_REPORT_GENERATED_VERSION } from './events/published.js';
export type { WeeklyReportGeneratedPayload } from './events/published.js';

export { dashboardContributions } from './ui/contributions.js';
export {
  parseSummaryBlocks,
  toChartView,
  toDeltaTableView,
  toDocumentView,
  toMetricView,
  toNarrativeView,
  toTableView,
} from './ui/projection.js';
export type { ProjectionOptions } from './ui/projection.js';
export { dashboardProjections } from './ui/projections.js';
export { toCostReport } from './ui/from-output.js';
export type { WeeklyReportOutput } from './contracts.js';
