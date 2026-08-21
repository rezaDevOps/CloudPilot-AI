import {
  CACHE_PORT,
  LLM_PORT,
  STORAGE_PORT,
  defineOperation,
  healthFromChecks,
  type HealthCheck,
  type LifecycleResult,
  type PluginContext,
  type PluginDefinition,
  type PluginRegistration,
} from '@cloudpilot/kernel';
import { DateRange, SemVer, ValidationError, err, ok } from '@cloudpilot/shared';
import type { JsonValue, OperationId, PluginId, Result } from '@cloudpilot/types';

import { GenerateWeeklyCostReportUseCase } from './application/generate-weekly-report.js';
import type { CostDataPort, ReportRendererPort, SummarizerPort } from './application/ports.js';
import { WEEKLY_REPORT_GENERATED, weeklyReportGeneratedEvent } from './events/published.js';
import {
  costQueryInput,
  costQueryOutput,
  weeklyReportInput,
  weeklyReportOutput,
} from './contracts.js';
import { dashboardContributions } from './ui/contributions.js';
import { dashboardProjections } from './ui/projections.js';

/**
 * The FinOps capability.
 *
 * Imports no AWS SDK, no MCP client, no HTTP framework and no React. It
 * declares what it needs, contributes what it offers, and the composition root
 * decides how any of it is reached.
 */

function semver(value: string): SemVer {
  const parsed = SemVer.parse(value);
  if (!parsed.ok) throw new Error(`finops plugin has an invalid version: ${value}`);
  return parsed.value;
}

/**
 * Collaborators the host binds.
 *
 * Passed to the factory rather than resolved inside the plugin, because the
 * same plugin runs in two topologies: with a direct cloud gateway inside the
 * MCP server, and through an MCP tool everywhere else.
 */
export interface FinOpsPluginDependencies {
  readonly costData: CostDataPort;
  readonly renderer: ReportRendererPort;
  readonly summarizer: SummarizerPort;
}

export function createFinOpsPlugin(deps: FinOpsPluginDependencies): PluginDefinition {
  return {
    id: 'finops' as PluginId,
    name: 'FinOps',
    version: semver('1.0.0'),
    description: 'AWS cost analysis, weekly reporting and optimisation insight',
    author: { name: 'CloudPilot AI', url: 'https://github.com/cloudpilot-ai' },
    license: 'Apache-2.0',
    minimumPlatformVersion: semver('0.1.0'),

    requiredPorts: [LLM_PORT],
    optionalPorts: [STORAGE_PORT, CACHE_PORT],

    permissions: [
      {
        action: 'aws:ce:GetCostAndUsage',
        reason: 'Reads daily cost and usage data to build the weekly spend report',
      },
      {
        action: 'llm:invoke',
        reason: 'Generates the narrative summary that accompanies each cost report',
      },
    ],

    capabilities: [
      {
        id: 'finops.weekly-cost-report',
        kind: 'report',
        summary: 'Weekly AWS spend by service, with week-over-week movement and an AI summary',
      },
    ],

    transports: ['rest', 'mcp', 'cli'],

    async onLoad(context: PluginContext): LifecycleResult {
      // `config.get` is typed by its fallback, so an out-of-range value can only
      // arrive as an unvalidated `JsonValue`. Reading it as one keeps the guard
      // meaningful rather than statically dead.
      const configured: JsonValue = context.config.get<JsonValue>('defaultDays', 7);

      if (typeof configured !== 'number' || !Number.isInteger(configured)) {
        return err(
          new ValidationError('finops.defaultDays must be a whole number', {
            context: { received: configured },
          }),
        );
      }

      if (configured < 1 || configured > 92) {
        // Cost Explorer will not serve an arbitrarily long window, and a
        // nonsensical period is better rejected at boot than mid-request.
        return err(
          new ValidationError('finops.defaultDays must be between 1 and 92', {
            context: { received: configured },
          }),
        );
      }

      return await Promise.resolve(ok(undefined));
    },

    register(context: PluginContext): Promise<Result<PluginRegistration, never>> {
      const useCase = new GenerateWeeklyCostReportUseCase({
        costData: deps.costData,
        renderer: deps.renderer,
        summarizer: deps.summarizer,
        clock: context.platform.clock,
        logger: context.observability.logger,
      });

      const weeklyReport = defineOperation({
        id: 'finops.reports.weekly.get' as OperationId,
        summary:
          'Generates the weekly AWS cost report: spend by service, week-over-week movement and an AI summary',
        // A query: it reads cost data and produces a report without changing
        // anything, so it is safe to repeat and cacheable.
        kind: 'query',
        input: weeklyReportInput,
        output: weeklyReportOutput,
        auth: 'required',
        policy: { action: 'finops.reports.read', resourceType: 'report' },
        exposure: {
          rest: { method: 'GET', path: '/reports/weekly' },
          mcp: { toolName: 'finops_weekly_report', readOnlyHint: true },
          cli: { command: 'report:weekly', aliases: ['rw'] },
        },
        // Cost Explorer bills per request and refreshes on the order of hours,
        // so fifteen minutes is well inside the staleness the data already has
        // and turns a dashboard refresh loop from five billed calls into none.
        // The platform decides where the cache sits — after authorization,
        // always; the plugin decides only how stale its own data may be.
        cache: { ttlSeconds: 900 },

        handle: async (input, operationContext) => {
          // `days` and `compareToPrevious` carry schema defaults, so they are
          // always present by the time a handler runs — guarding them would be
          // dead code. `endingOn` has no default and is spread conditionally,
          // because under `exactOptionalPropertyTypes` an absent optional and
          // one set to `undefined` are different types.
          const result = await useCase.execute({
            ...(input.endingOn === undefined ? {} : { endingOn: input.endingOn }),
            days: input.days,
            compareToPrevious: input.compareToPrevious,
            skipSummary: !input.includeSummary,
          });

          if (!result.ok) return result;

          const { report, markdown, summary } = result.value;

          const published = await context.messaging.events.publish(
            weeklyReportGeneratedEvent({
              period: report.period,
              total: report.total.toDecimalString(),
              currency: report.currency,
              serviceCount: report.services.length,
              correlationId: operationContext.correlationId,
              occurredAt: context.platform.clock.now(),
            }),
          );

          if (!published.ok) {
            // A subscriber problem must not fail the report that was
            // successfully produced.
            operationContext.logger.warn('Could not publish report event', {
              errorCode: published.error.code,
            });
          }

          return ok({
            period: { start: report.period.start, end: report.period.end },
            currency: report.currency,
            // An exact decimal string, never a JSON number: a double would
            // discard precision the whole Money type exists to preserve.
            total: report.total.toDecimalString(),
            serviceCount: report.services.length,
            containsEstimates: report.containsEstimates,
            services: report.services.map((service) => ({
              service: service.service,
              amount: service.amount.toDecimalString(),
              rank: service.rank,
              shareOfTotal: service.shareOfTotal,
            })),
            deltas: report.deltas.map((delta) => ({
              service: delta.service,
              previous: delta.previous.toDecimalString(),
              current: delta.current.toDecimalString(),
              absoluteChange: delta.absoluteChange.toDecimalString(),
              relativeChange: delta.relativeChange,
              isNew: delta.isNew,
            })),
            markdown,
            ...(summary === undefined
              ? {}
              : { summary: summary.text, promptVersion: summary.promptVersion }),
          });
        },
      });

      const costQuery = defineOperation({
        id: 'finops.cost.get_and_usage' as OperationId,
        summary:
          'Returns AWS spend grouped by service for a date range. Amounts are exact decimal strings.',
        kind: 'query',
        input: costQueryInput,
        output: costQueryOutput,
        auth: 'required',
        policy: { action: 'finops.cost.read', resourceType: 'cost-data' },
        // MCP only. This is the credential-holding boundary: exposing it over
        // REST would let a browser reach cost data without passing through the
        // server that owns the provider connection.
        exposure: { mcp: { toolName: 'finops_get_cost_and_usage', readOnlyHint: true } },

        handle: async (input) => {
          const period = DateRange.create(input.start, input.end);
          if (!period.ok) return period;

          const data = await deps.costData.fetch({ period: period.value, groupBy: 'service' });
          if (!data.ok) return data;

          return ok({
            currency: data.value.currency,
            containsEstimates: data.value.containsEstimates,
            services: data.value.services.map((service) => ({
              service: service.service,
              amount: service.amount.toDecimalString(),
            })),
          });
        },
      });

      return Promise.resolve(
        ok({
          agents: [],
          operations: [weeklyReport, costQuery],
          subscriptions: [],
          schedules: [
            {
              // The report becomes genuinely weekly here. In-memory today,
              // EventBridge Scheduler later — a binding change, not a rewrite.
              name: 'finops-weekly-report',
              trigger: { kind: 'cron', expression: '0 8 ? * MON *', timezone: 'UTC' },
              operationId: 'finops.reports.weekly.get',
              input: { days: 7, compareToPrevious: true, includeSummary: true },
              enabled: false,
              description: 'Generates the weekly cost report every Monday at 08:00 UTC',
            },
          ],
          ui: dashboardContributions(),
          projections: dashboardProjections(),
        }),
      );
    },

    async health(context: PluginContext) {
      const checks: HealthCheck[] = [];

      const cache = context.optional(CACHE_PORT);
      checks.push({
        name: 'cache',
        status: cache === undefined ? 'degraded' : 'healthy',
        ...(cache === undefined
          ? { message: 'No cache bound; every report will re-query the cost provider' }
          : {}),
      });

      // A report needs a period; if the clock cannot produce a valid one,
      // nothing downstream will work.
      const period = DateRange.endingOn(context.platform.clock.today(), 7);
      checks.push({
        name: 'clock',
        status: period.ok ? 'healthy' : 'unhealthy',
        ...(period.ok ? {} : { message: period.error.message }),
      });

      return await Promise.resolve(healthFromChecks(checks, context.platform.clock.now()));
    },
  };
}

export { WEEKLY_REPORT_GENERATED };
