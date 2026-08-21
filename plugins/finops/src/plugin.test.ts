import type { CostGatewayPort } from '@cloudpilot/cloud';
import {
  FakeLLM,
  FixedClock,
  InMemoryLogger,
  InMemoryMetrics,
  InProcessEventBus,
  PluginHost,
  SequentialIdGenerator,
  WidgetRegistry,
  createPluginContext,
  textResponse,
  type PluginContext,
  type PortResult,
} from '@cloudpilot/kernel';
import { AWS } from '@cloudpilot/cloud';
import { Money, SemVer, ok } from '@cloudpilot/shared';
import type { CurrencyCode, PluginId } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { CostDataPort, CostDataResult } from './application/ports.js';
import { GatewayCostDataAdapter } from './infrastructure/cost-data.js';
import { MarkdownReportRenderer } from './infrastructure/markdown-renderer.js';
import { createFinOpsPlugin } from './plugin.js';
import { WEEKLY_REPORT_GENERATED, weeklyReportGeneratedEvent } from './events/published.js';
import { dashboardContributions } from './ui/contributions.js';

function version(): SemVer {
  const parsed = SemVer.parse('0.1.0');
  if (!parsed.ok) throw new Error('bad fixture');
  return parsed.value;
}

const stubCostData: CostDataPort = {
  fetch: (): PortResult<CostDataResult> => {
    const amount = Money.fromDecimalString('412.60', 'USD');
    if (!amount.ok) throw new Error('bad fixture');

    return Promise.resolve(
      ok({
        services: [{ service: 'Amazon EC2', amount: amount.value }],
        currency: 'USD',
        containsEstimates: false,
      }),
    );
  },
};

function harness(overrides: { costData?: CostDataPort } = {}) {
  const logger = new InMemoryLogger();
  const metrics = new InMemoryMetrics();
  const events = new InProcessEventBus(logger);

  const plugin = createFinOpsPlugin({
    costData: overrides.costData ?? stubCostData,
    renderer: new MarkdownReportRenderer(),
    summarizer: {
      summarize: () =>
        Promise.resolve(
          ok({ text: 'A summary.', promptId: 'finops.weekly-cost-summary', promptVersion: 1 }),
        ),
    },
  });

  const context: PluginContext = createPluginContext({
    pluginId: 'finops' as PluginId,
    platformVersion: version(),
    logger,
    metrics,
    clock: new FixedClock('2026-08-08T00:00:00.000Z'),
    ids: new SequentialIdGenerator(),
    llm: new FakeLLM([textResponse('unused')]),
    events,
  });

  return { plugin, context, events, logger };
}

describe('manifest', () => {
  it('declares complete enterprise metadata', () => {
    const { plugin } = harness();

    expect(plugin.id).toBe('finops');
    expect(plugin.name).toBe('FinOps');
    expect(plugin.version.toString()).toBe('1.0.0');
    expect(plugin.license).toBe('Apache-2.0');
    expect(plugin.minimumPlatformVersion.toString()).toBe('0.1.0');
  });

  it('justifies every permission it requests', () => {
    const { plugin } = harness();

    for (const permission of plugin.permissions) {
      expect(permission.reason.length).toBeGreaterThan(10);
    }
    expect(plugin.permissions.map((p) => p.action)).toContain('aws:ce:GetCostAndUsage');
  });

  it('requires an LLM and treats storage and cache as optional', () => {
    const { plugin } = harness();

    expect(plugin.requiredPorts.map((port) => port.key)).toEqual(['ai.llm']);
    expect(plugin.optionalPorts.map((port) => port.key).sort()).toEqual([
      'data.cache',
      'data.storage',
    ]);
  });

  it('advertises the weekly report capability', () => {
    const { plugin } = harness();
    expect(plugin.capabilities.map((c) => c.id)).toEqual(['finops.weekly-cost-report']);
  });
});

describe('lifecycle', () => {
  it('completes load → register through the host', async () => {
    const { plugin, context } = harness();

    const host = new PluginHost({
      platformVersion: version(),
      resolvePort: () => ({}),
      createContext: () => context,
    });

    expect((await host.load(plugin)).ok).toBe(true);
    expect((await host.register(plugin.id)).ok).toBe(true);
  });

  it('rejects an out-of-range defaultDays at load', async () => {
    // Better caught at boot than mid-request: Cost Explorer will not serve an
    // arbitrarily long window.
    const { plugin, context } = harness();
    const badContext: PluginContext = {
      ...context,
      config: { get: <T>(_k: string, _f: T) => 500 as T, has: () => true },
    };

    const loaded = await plugin.onLoad?.(badContext);
    expect(loaded?.ok).toBe(false);
  });

  it('rejects a non-numeric defaultDays', async () => {
    const { plugin, context } = harness();
    const badContext: PluginContext = {
      ...context,
      config: { get: <T>(_k: string, _f: T) => 'seven' as T, has: () => true },
    };

    expect((await plugin.onLoad?.(badContext))?.ok).toBe(false);
  });

  it('reports healthy when a cache is bound', async () => {
    const { plugin, context } = harness();
    const cached: PluginContext = {
      ...context,
      optional: (token) => (token.key === 'data.cache' ? ({} as never) : undefined),
    };

    const health = await plugin.health?.(cached);

    expect(health?.status).toBe('healthy');
    expect(health?.checks.find((check) => check.name === 'cache')?.message).toBeUndefined();
  });

  it('reports degraded health when no cache is bound', async () => {
    // Every report re-queries the provider without one, which is worth
    // surfacing without pulling the plugin from rotation.
    const { plugin, context } = harness();

    const health = await plugin.health?.(context);

    expect(health?.status).toBe('degraded');
    expect(health?.checks.find((check) => check.name === 'cache')?.status).toBe('degraded');
    expect(health?.checks.find((check) => check.name === 'clock')?.status).toBe('healthy');
  });
});

describe('contributed operations', () => {
  async function operations() {
    const { plugin, context, events, logger } = harness();
    const registration = await plugin.register(context);
    if (!registration.ok) throw new Error('registration failed');
    return {
      operations: registration.value.operations,
      registration: registration.value,
      events,
      logger,
    };
  }

  it('contributes the weekly report and the granular cost tool', async () => {
    const { operations: ops } = await operations();

    expect(ops.map((operation) => operation.id).sort()).toEqual([
      'finops.cost.get_and_usage',
      'finops.reports.weekly.get',
    ]);
  });

  it('classifies both as safe queries', async () => {
    const { operations: ops } = await operations();
    expect(ops.every((operation) => operation.kind === 'query')).toBe(true);
  });

  it('publishes a report event on success', async () => {
    const { operations: ops, events } = await operations();
    const report = ops.find((operation) => operation.id === 'finops.reports.weekly.get');

    await report?.handle(
      { days: 7, compareToPrevious: false, includeSummary: false },
      {
        principal: { id: 't', type: 'user', roles: [] },
        correlationId: 'c-1' as never,
        logger: new InMemoryLogger(),
        transport: 'cli',
      },
    );

    expect(events.published.map((event) => event.name)).toEqual([WEEKLY_REPORT_GENERATED]);
  });

  it('returns money as an exact decimal string', async () => {
    const { operations: ops } = await operations();
    const report = ops.find((operation) => operation.id === 'finops.reports.weekly.get');

    const result = await report?.handle(
      { days: 7, compareToPrevious: false, includeSummary: false },
      {
        principal: { id: 't', type: 'user', roles: [] },
        correlationId: 'c-1' as never,
        logger: new InMemoryLogger(),
        transport: 'cli',
      },
    );

    expect(result?.ok === true && (result.value as { total: string }).total).toBe('412.6');
  });

  it('serves the granular cost tool', async () => {
    const { operations: ops } = await operations();
    const tool = ops.find((operation) => operation.id === 'finops.cost.get_and_usage');

    const result = await tool?.handle(
      { start: '2026-07-28', end: '2026-08-04' },
      {
        principal: { id: 't', type: 'user', roles: [] },
        correlationId: 'c-1' as never,
        logger: new InMemoryLogger(),
        transport: 'mcp',
      },
    );

    expect(result?.ok === true && (result.value as { services: unknown[] }).services).toHaveLength(
      1,
    );
  });

  it('rejects an inverted period in the cost tool', async () => {
    const { operations: ops } = await operations();
    const tool = ops.find((operation) => operation.id === 'finops.cost.get_and_usage');

    const result = await tool?.handle(
      { start: '2026-08-04', end: '2026-07-28' },
      {
        principal: { id: 't', type: 'user', roles: [] },
        correlationId: 'c-1' as never,
        logger: new InMemoryLogger(),
        transport: 'mcp',
      },
    );

    expect(result?.ok).toBe(false);
  });

  it('includes the summary and its prompt version when requested', async () => {
    const { operations: ops } = await operations();
    const report = ops.find((operation) => operation.id === 'finops.reports.weekly.get');

    const result = await report?.handle(
      { days: 7, compareToPrevious: true, includeSummary: true },
      {
        principal: { id: 't', type: 'user', roles: [] },
        correlationId: 'c-1' as never,
        logger: new InMemoryLogger(),
        transport: 'rest',
      },
    );

    expect(result?.ok === true && result.value).toMatchObject({
      summary: 'A summary.',
      promptVersion: 1,
    });
  });

  it('honours an explicit period end', async () => {
    const { operations: ops } = await operations();
    const report = ops.find((operation) => operation.id === 'finops.reports.weekly.get');

    const result = await report?.handle(
      { endingOn: '2026-05-01', days: 7, compareToPrevious: false, includeSummary: false },
      {
        principal: { id: 't', type: 'user', roles: [] },
        correlationId: 'c-1' as never,
        logger: new InMemoryLogger(),
        transport: 'cli',
      },
    );

    expect(result?.ok === true && (result.value as { period: { end: string } }).period.end).toBe(
      '2026-05-01',
    );
  });

  it('still returns the report when the event bus rejects the notification', async () => {
    // A subscriber problem must not fail a report that was produced correctly.
    const { plugin } = harness();
    const logger = new InMemoryLogger();

    const failingEvents = {
      publish: () =>
        Promise.resolve({
          ok: false as const,
          error: new (class extends Error {
            public readonly code = 'INFRASTRUCTURE';
          })('bus unavailable'),
        }),
      subscribe: () => () => undefined,
    };

    const context = createPluginContext({
      pluginId: 'finops' as PluginId,
      platformVersion: version(),
      logger,
      metrics: new InMemoryMetrics(),
      clock: new FixedClock('2026-08-08T00:00:00.000Z'),
      ids: new SequentialIdGenerator(),
      events: failingEvents as never,
    });

    const registration = await plugin.register(context);
    if (!registration.ok) throw new Error('registration failed');

    const report = registration.value.operations.find(
      (operation) => operation.id === 'finops.reports.weekly.get',
    );

    const result = await report?.handle(
      { days: 7, compareToPrevious: false, includeSummary: false },
      {
        principal: { id: 't', type: 'user', roles: [] },
        correlationId: 'c-1' as never,
        logger,
        transport: 'cli',
      },
    );

    expect(result?.ok).toBe(true);
    expect(logger.logs.some((log) => log.level === 'warn')).toBe(true);
  });

  it('registers a weekly schedule, disabled by default', async () => {
    const { registration } = await operations();

    expect(registration.schedules[0]).toMatchObject({
      name: 'finops-weekly-report',
      operationId: 'finops.reports.weekly.get',
      enabled: false,
    });
  });
});

describe('event contract', () => {
  it('carries the period, total and currency', () => {
    const period = { start: '2026-07-28', end: '2026-08-04' } as never;

    const event = weeklyReportGeneratedEvent({
      period,
      total: '412.60',
      currency: 'USD',
      serviceCount: 3,
      correlationId: 'c-1' as never,
      occurredAt: '2026-08-08T00:00:00.000Z' as never,
    });

    expect(event.name).toBe(WEEKLY_REPORT_GENERATED);
    expect(event.source).toBe('finops');
    expect(event.payload).toMatchObject({ total: '412.60', currency: 'USD', serviceCount: 3 });
  });

  it('produces a payload a consumer-declared schema accepts', () => {
    // Consumers validate with their own schema rather than importing ours —
    // this asserts the shape that contract describes.
    const consumerSchema = z.object({
      periodStart: z.string(),
      periodEnd: z.string(),
      total: z.string(),
      currency: z.string(),
      serviceCount: z.number(),
    });

    const event = weeklyReportGeneratedEvent({
      period: { start: '2026-07-28', end: '2026-08-04' } as never,
      total: '1.00',
      currency: 'USD',
      serviceCount: 1,
      correlationId: 'c' as never,
      occurredAt: '2026-08-08T00:00:00.000Z' as never,
    });

    expect(consumerSchema.safeParse(event.payload).success).toBe(true);
  });
});

describe('UI contributions', () => {
  it('contributes the four dashboard cards the MVP calls for', () => {
    const dashboard = dashboardContributions().filter((entry) => entry.slot === 'dashboard');

    expect(dashboard.map((entry) => entry.title)).toEqual([
      'Weekly Cost',
      'Top Services',
      'Cost Trend',
      'AI Insights',
    ]);
  });

  it('declares complete metadata for every widget', () => {
    for (const widget of dashboardContributions()) {
      expect(widget.id).toMatch(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/);
      expect(widget.version).toBeGreaterThan(0);
      expect(widget.description.length).toBeGreaterThan(10);
      expect(widget.permissions.length).toBeGreaterThan(0);
      expect(widget.supportedLayouts.length).toBeGreaterThan(0);
      expect(widget.supportedThemes).toEqual(['light', 'dark']);
    }
  });

  it('registers cleanly against the metadata-driven registry', () => {
    const registry = new WidgetRegistry();
    const registered = registry.registerAll('finops' as PluginId, dashboardContributions());

    expect(registered.ok).toBe(true);
    expect(registry.size).toBe(5);
  });

  it('declares category intent rather than naming a component', () => {
    // Naming a component would make every visual change a plugin change.
    const categories = dashboardContributions().map((widget) => widget.category);

    expect(categories).toEqual(['metric', 'table', 'chart', 'narrative', 'document']);
    expect(JSON.stringify(dashboardContributions())).not.toContain('StatTile');
  });

  it('declines a layout it cannot render well in', () => {
    // A table at `compact` would truncate to uselessness; omitting it beats
    // rendering it badly.
    const table = dashboardContributions().find((widget) => widget.category === 'table');
    expect(table?.supportedLayouts).not.toContain('compact');
  });

  it('gates the model-generated narrative behind its own permission', () => {
    // An organisation may want to allow reading figures without allowing
    // model-generated commentary on them.
    const insights = dashboardContributions().find((w) => w.id === 'finops.ai-insights');
    expect(insights?.permissions).toContain('finops.insights.read');
  });

  it('refreshes the token-costing widget far less often than the figures', () => {
    const insights = dashboardContributions().find((w) => w.id === 'finops.ai-insights');
    const cost = dashboardContributions().find((w) => w.id === 'finops.weekly-cost');

    expect(insights?.refreshIntervalSeconds).toBeGreaterThan(cost?.refreshIntervalSeconds ?? 0);
  });

  it('is pure JSON with no framework reference', () => {
    // The property that lets a plugin add dashboard cards without a line
    // changing in apps/web.
    const serialised = JSON.stringify(dashboardContributions());

    // Round-trips losslessly, which only holds if the descriptors are plain
    // data — a component reference or function would be dropped or throw.
    const parsed: unknown = JSON.parse(serialised);
    expect(parsed).toEqual(dashboardContributions());
    expect(serialised).not.toContain('function');
  });

  it('points every widget at a registered operation', () => {
    for (const contribution of dashboardContributions()) {
      expect(contribution.operationId).toBe('finops.reports.weekly.get');
    }
  });
});

describe('GatewayCostDataAdapter', () => {
  const gateway: CostGatewayPort = {
    provider: AWS,
    capabilities: () => ({
      provider: AWS,
      displayName: 'test',
      metrics: ['amortized'],
      granularities: ['total'],
      dimensions: ['service'],
      supportsTagGrouping: false,
      billsPerRequest: true,
    }),
    query: (query) => {
      const amount = Money.fromDecimalString('100.50', 'USD');
      if (!amount.ok) throw new Error('bad fixture');

      return Promise.resolve(
        ok({
          period: query.period,
          granularity: query.granularity,
          metric: query.metric,
          currency: 'USD' as CurrencyCode,
          entries: [
            {
              period: query.period,
              dimensions: { service: 'Amazon EC2' },
              amount: amount.value,
              estimated: true,
            },
            // No `service` dimension: skipped rather than surfaced as an
            // entry named "undefined".
            { period: query.period, dimensions: {}, amount: amount.value, estimated: false },
          ],
          metadata: { provider: AWS, requestCount: 1, truncated: false, containsEstimates: true },
        }),
      );
    },
  };

  async function fetchWith(port: CostGatewayPort) {
    const adapter = new GatewayCostDataAdapter(port, new SequentialIdGenerator());
    const period = await import('@cloudpilot/shared').then((m) =>
      m.DateRange.create('2026-07-28', '2026-08-04'),
    );
    if (!period.ok) throw new Error('bad fixture');

    return await adapter.fetch({ period: period.value, groupBy: 'service' });
  }

  it('maps gateway entries into service costs', async () => {
    const result = await fetchWith(gateway);

    expect(result.ok && result.value.services).toEqual([
      expect.objectContaining({ service: 'Amazon EC2' }),
    ]);
  });

  it('propagates the estimate flag', async () => {
    const result = await fetchWith(gateway);
    expect(result.ok && result.value.containsEstimates).toBe(true);
  });

  it('requests amortized cost, so commitments are spread across the period', async () => {
    // Otherwise a weekly report is distorted by the day an annual commitment
    // happened to be billed.
    let requested: string | undefined;

    await fetchWith({
      ...gateway,
      query: (query) => {
        requested = query.metric;
        return gateway.query(query, { correlationId: 'c' as never });
      },
    });

    expect(requested).toBe('amortized');
  });

  it('supplies an idempotency key so identical reads coalesce', async () => {
    // The same week requested twice costs one billable request, not two.
    let key: string | undefined;

    await fetchWith({
      ...gateway,
      query: (query, context) => {
        key = context.idempotencyKey;
        return gateway.query(query, context);
      },
    });

    expect(key).toBe('finops:weekly:2026-07-28:2026-08-04');
  });
});
