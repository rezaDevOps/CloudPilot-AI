import type { WidgetProjection } from '@cloudpilot/kernel';
import { ValidationError, err, ok } from '@cloudpilot/shared';
import type { CloudPilotError } from '@cloudpilot/shared';
import type { Result, WidgetContent } from '@cloudpilot/types';

import type { CostReport } from '../domain/cost-report.js';
import type { WeeklyReportOutput } from '../contracts.js';
import { toCostReport } from './from-output.js';
import {
  toChartView,
  toDocumentView,
  toMetricView,
  toNarrativeView,
  toTableView,
  type ProjectionOptions,
} from './projection.js';

/**
 * The bridge from operation output to widget content.
 *
 * Each entry pairs a widget id with the function that turns *that widget's*
 * operation output into something the design system can paint. The platform
 * stores them without understanding them, which is what lets a dashboard render
 * FinOps data while `apps/web` remains unable to import this package.
 *
 * Every projection is total: a malformed payload becomes a `Result` error, which
 * `SlotResolver` turns into a single failed tile rather than a failed page.
 */

/** Narrows the untyped operation output before any projection touches it. */
function asWeeklyReport(output: unknown): Result<WeeklyReportOutput, CloudPilotError> {
  if (typeof output !== 'object' || output === null) {
    return err(new ValidationError('Expected a weekly report payload'));
  }

  const candidate = output as Partial<WeeklyReportOutput>;

  // A shallow shape check, not a re-validation: the operation's own output
  // schema already ran inside the dispatcher, and re-parsing here would mean
  // maintaining the same schema twice. This guards the one case that schema
  // cannot — a widget wired to the wrong operation.
  if (
    typeof candidate.currency !== 'string' ||
    typeof candidate.total !== 'string' ||
    !Array.isArray(candidate.services) ||
    !Array.isArray(candidate.deltas)
  ) {
    return err(
      new ValidationError('This widget is bound to an operation it cannot project', {
        context: { received: Object.keys(candidate).sort().join(',') },
      }),
    );
  }

  return ok(candidate as WeeklyReportOutput);
}

function project(
  output: unknown,
  build: (report: CostReport, payload: WeeklyReportOutput) => WidgetContent,
): Result<WidgetContent, CloudPilotError> {
  const payload = asWeeklyReport(output);
  if (!payload.ok) return payload;

  const report = toCostReport(payload.value);
  if (!report.ok) return report;

  return ok(build(report.value, payload.value));
}

/**
 * Projections for the widgets `dashboardContributions()` declares.
 *
 * The two lists are checked against each other in the plugin's tests: a widget
 * with no projection renders an empty card forever, and a projection with no
 * widget is dead code that looks like a feature.
 */
export function dashboardProjections(options: ProjectionOptions = {}): readonly WidgetProjection[] {
  return [
    {
      widgetId: 'finops.weekly-cost',
      project: (output) => project(output, (report) => toMetricView(report, options)),
    },
    {
      widgetId: 'finops.top-services',
      project: (output) => project(output, (report) => toTableView(report, options)),
    },
    {
      widgetId: 'finops.cost-trend',
      project: (output) => project(output, (report) => toChartView(report, options)),
    },
    {
      widgetId: 'finops.ai-insights',
      project: (output) =>
        project(output, (report, payload) =>
          toNarrativeView(
            // A report generated without a summary is not an error: the use case
            // degrades rather than failing when no model is bound, and the tile
            // should say so rather than show a stack.
            payload.summary ?? 'No AI summary was generated for this period.',
            payload.promptVersion === undefined
              ? undefined
              : `weekly-cost-summary v${String(payload.promptVersion)}`,
            report,
          ),
        ),
    },
    {
      widgetId: 'finops.weekly-report',
      project: (output) =>
        project(output, (report, payload) => toDocumentView(report, payload.markdown, options)),
    },
  ];
}
