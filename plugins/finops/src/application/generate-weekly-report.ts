import type { ClockPort, LoggerPort, PortResult } from '@cloudpilot/kernel';
import { DateRange, ok } from '@cloudpilot/shared';

import { buildCostReport, type CostReport } from '../domain/cost-report.js';
import type { CostDataPort, CostSummary, ReportRendererPort, SummarizerPort } from './ports.js';

export interface WeeklyCostReport {
  readonly report: CostReport;
  readonly markdown: string;
  /**
   * Absent when summarisation failed.
   *
   * A missing narrative does not invalidate the numbers, so the report is still
   * returned — see `execute`.
   */
  readonly summary?: CostSummary;
}

/**
 * Options accepted by the use case.
 *
 * Optional members carry an explicit `| undefined` so a caller can pass an
 * absent value through without a conditional spread at every call site. Under
 * `exactOptionalPropertyTypes` the narrower form would force callers to
 * reconstruct the object, which is how the dead `=== undefined` guards these
 * replaced crept in.
 */
export interface GenerateWeeklyCostReportOptions {
  /**
   * Exclusive end of the reporting period.
   *
   * Defaults to today, giving the seven days up to but not including today —
   * today's costs are still accruing, so including them would make every report
   * understate the most recent day and look like a drop.
   */
  readonly endingOn?: string | undefined;
  readonly days?: number | undefined;
  /** Fetch the preceding period too, enabling week-over-week deltas. */
  readonly compareToPrevious?: boolean | undefined;
  /** Skip the LLM call. Used by tests and by `--no-summary`. */
  readonly skipSummary?: boolean | undefined;
}

export interface GenerateWeeklyCostReportDependencies {
  readonly costData: CostDataPort;
  readonly renderer: ReportRendererPort;
  readonly summarizer: SummarizerPort;
  readonly clock: ClockPort;
  readonly logger: LoggerPort;
}

const DEFAULT_DAYS = 7;

/**
 * Produces the weekly cost report.
 *
 * The MVP's central use case. It knows nothing about AWS, MCP, Bedrock or any
 * transport — only the four ports above — which is what lets the same code run
 * in the CLI, behind a REST route, as an MCP tool and inside an agent.
 */
export class GenerateWeeklyCostReportUseCase {
  readonly #deps: GenerateWeeklyCostReportDependencies;

  public constructor(deps: GenerateWeeklyCostReportDependencies) {
    this.#deps = deps;
  }

  public async execute(
    options: GenerateWeeklyCostReportOptions = {},
  ): PortResult<WeeklyCostReport> {
    const period = DateRange.endingOn(
      options.endingOn ?? this.#deps.clock.today(),
      options.days ?? DEFAULT_DAYS,
    );
    if (!period.ok) return period;

    const current = await this.#deps.costData.fetch({
      period: period.value,
      groupBy: 'service',
    });
    if (!current.ok) return current;

    let previousServices;
    if (options.compareToPrevious === true) {
      const previous = await this.#deps.costData.fetch({
        // Half-open ranges make this exact: the previous period ends where this
        // one begins, so no day is counted twice or missed.
        period: period.value.previous(),
        groupBy: 'service',
      });
      if (!previous.ok) return previous;

      previousServices = previous.value.services;
    }

    const report = buildCostReport({
      period: period.value,
      currency: current.value.currency,
      services: current.value.services,
      containsEstimates: current.value.containsEstimates,
      ...(previousServices === undefined ? {} : { previousServices }),
    });
    if (!report.ok) return report;

    const markdown = this.#deps.renderer.render(report.value);

    if (options.skipSummary === true) {
      return ok({ report: report.value, markdown });
    }

    const summary = await this.#deps.summarizer.summarize(report.value, markdown);

    if (!summary.ok) {
      // The numbers are correct whether or not a model was available to
      // describe them. Failing the whole report because the narrative failed
      // would make an LLM outage look like a cost-data outage.
      this.#deps.logger.warn('Cost report generated without an AI summary', {
        errorCode: summary.error.code,
      });
      return ok({ report: report.value, markdown });
    }

    return ok({ report: report.value, markdown, summary: summary.value });
  }
}
