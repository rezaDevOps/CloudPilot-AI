import type { WidgetDescriptor } from '@cloudpilot/kernel';
import type { OperationId } from '@cloudpilot/types';

const WEEKLY_REPORT = 'finops.reports.weekly.get' as OperationId;

/**
 * Widgets this plugin contributes.
 *
 * Pure metadata. No component, no markup, no framework import — the design
 * system binds a component per `category`, so a visual redesign never reaches
 * this file and a new widget never reaches the web application.
 *
 * `category` states intent rather than naming a component: "this is a metric",
 * not "this is a StatTile". Naming the component would make every styling
 * decision a plugin change.
 */
export function dashboardContributions(): readonly WidgetDescriptor[] {
  return [
    {
      id: 'finops.weekly-cost',
      version: 1,
      title: 'Weekly Cost',
      description: 'Total AWS spend across the last seven days, with the period covered',
      category: 'metric',
      permissions: ['finops.reports.read'],
      // A single figure reads well at any size.
      supportedLayouts: ['compact', 'standard', 'wide', 'full'],
      supportedThemes: ['light', 'dark'],
      slot: 'dashboard',
      operationId: WEEKLY_REPORT,
      params: { days: 7, includeSummary: false },
      order: 10,
      refreshIntervalSeconds: 3600,
    },
    {
      id: 'finops.top-services',
      version: 1,
      title: 'Top Services',
      description: 'Highest-spending AWS services for the period, with each share of total',
      category: 'table',
      permissions: ['finops.reports.read'],
      // A table needs room for columns; at `compact` it would truncate to
      // uselessness, so it declines that layout rather than rendering badly.
      supportedLayouts: ['standard', 'wide', 'full'],
      supportedThemes: ['light', 'dark'],
      slot: 'dashboard',
      operationId: WEEKLY_REPORT,
      params: { days: 7, includeSummary: false },
      order: 20,
      refreshIntervalSeconds: 3600,
    },
    {
      id: 'finops.cost-trend',
      version: 1,
      title: 'Cost Trend',
      description: 'Daily spend over the last 30 days, showing direction of travel',
      category: 'chart',
      permissions: ['finops.reports.read'],
      supportedLayouts: ['wide', 'full'],
      supportedThemes: ['light', 'dark'],
      slot: 'dashboard',
      operationId: WEEKLY_REPORT,
      params: { days: 30, compareToPrevious: false, includeSummary: false },
      order: 30,
      refreshIntervalSeconds: 3600,
    },
    {
      id: 'finops.ai-insights',
      version: 1,
      title: 'AI Insights',
      description: 'Narrative summary of spend, movement and optimisation opportunities',
      category: 'narrative',
      // Distinct from reading a report: a narrative is model-generated, and an
      // organisation may want to gate that separately from the raw figures.
      permissions: ['finops.reports.read', 'finops.insights.read'],
      supportedLayouts: ['standard', 'wide', 'full'],
      supportedThemes: ['light', 'dark'],
      slot: 'dashboard',
      operationId: WEEKLY_REPORT,
      params: { days: 7, includeSummary: true },
      order: 40,
      // Generating this costs tokens, so it refreshes far less often than the
      // figures beside it.
      refreshIntervalSeconds: 21_600,
    },
    {
      id: 'finops.weekly-report',
      version: 1,
      title: 'Weekly Cost Report',
      description: 'The full rendered cost report, including week-over-week movement',
      category: 'document',
      permissions: ['finops.reports.read'],
      // A full document needs the page.
      supportedLayouts: ['full'],
      supportedThemes: ['light', 'dark'],
      slot: 'reports',
      operationId: WEEKLY_REPORT,
      params: { days: 7, includeSummary: true },
      order: 10,
    },
  ];
}
