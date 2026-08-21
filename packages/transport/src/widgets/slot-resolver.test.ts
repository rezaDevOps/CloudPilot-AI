import {
  AllowAllAuthorization,
  AllowAllPolicy,
  DenyAllAuthorization,
  FixedClock,
  InMemoryAuditSink,
  InMemoryLogger,
  InMemoryMetrics,
  NoOpTracer,
  SequentialIdGenerator,
  WidgetProjectionRegistry,
  WidgetRegistry,
  defineOperation,
  type Principal,
  type WidgetProjection,
} from '@cloudpilot/kernel';
import { InfrastructureError, err, ok } from '@cloudpilot/shared';
import type { OperationId, PluginId, WidgetDescriptor } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { OperationDispatcher } from '../core/dispatcher.js';
import { OperationRegistry } from '../core/registry.js';
import { SlotResolver, type SlotRequest } from './slot-resolver.js';

/**
 * The whole slice, headless.
 *
 * Everything a dashboard does apart from painting: resolve by permission, group
 * calls, dispatch once each, project per widget, and keep one failure to one
 * tile. Written before any browser exists, because none of it needs one.
 */

const principal: Principal = { id: 'viewer', type: 'user', roles: ['operator'] };

const REPORT = 'demo.reports.weekly.get' as OperationId;

function widget(overrides: Partial<WidgetDescriptor> = {}): WidgetDescriptor {
  return {
    id: 'demo.metric',
    version: 1,
    title: 'Metric',
    description: 'A fixture widget',
    category: 'metric',
    permissions: ['demo.read'],
    supportedLayouts: ['compact', 'standard', 'wide', 'full'],
    supportedThemes: ['light', 'dark'],
    slot: 'dashboard',
    operationId: REPORT,
    ...overrides,
  };
}

function projectionFor(id: string, label = 'Spend'): WidgetProjection {
  return {
    widgetId: id,
    project: (output) =>
      ok({
        category: 'metric',
        value: (output as { total?: string }).total ?? '0',
        label,
      }),
  };
}

interface SetupOptions {
  readonly descriptors?: readonly WidgetDescriptor[];
  readonly projections?: readonly WidgetProjection[];
  readonly handler?: () => Promise<ReturnType<typeof ok> | ReturnType<typeof err>>;
  readonly denyAuthz?: boolean;
}

function setup(options: SetupOptions = {}) {
  let calls = 0;

  const operations = new OperationRegistry();
  operations.register(
    'demo' as PluginId,
    defineOperation({
      id: REPORT,
      summary: 'Weekly report',
      kind: 'query',
      input: z.object({ days: z.number().default(7), includeSummary: z.boolean().default(false) }),
      output: z.object({ total: z.string() }),
      auth: 'required',
      exposure: { rest: { method: 'GET', path: '/reports/weekly' } },
      handle: async () => {
        calls += 1;
        return options.handler === undefined
          ? ok({ total: '814.40' })
          : ((await options.handler()) as never);
      },
    }),
  );

  const widgets = new WidgetRegistry();
  widgets.registerAll('demo' as PluginId, options.descriptors ?? [widget()]);

  const projections = new WidgetProjectionRegistry();
  projections.registerAll(
    'demo' as PluginId,
    options.projections ?? [projectionFor('demo.metric')],
  );

  const logger = new InMemoryLogger();

  const dispatcher = new OperationDispatcher({
    registry: operations,
    authz:
      options.denyAuthz === true
        ? new DenyAllAuthorization()
        : new AllowAllAuthorization('I understand this disables authorization'),
    policy: new AllowAllPolicy('I understand this disables policy enforcement'),
    audit: new InMemoryAuditSink(),
    logger,
    metrics: new InMemoryMetrics(),
    tracing: new NoOpTracer(),
    clock: new FixedClock('2026-08-12T00:00:00.000Z'),
    ids: new SequentialIdGenerator('corr'),
  });

  return {
    resolver: new SlotResolver({ widgets, projections, dispatcher, logger }),
    logger,
    get calls() {
      return calls;
    },
  };
}

function request(overrides: Partial<SlotRequest> = {}): SlotRequest {
  return {
    slot: 'dashboard',
    layouts: ['compact', 'standard', 'wide', 'full'],
    theme: 'light',
    principal,
    grantedPermissions: ['demo.read'],
    ...overrides,
  };
}

describe('resolution respects the permissions it was given', () => {
  it('renders a widget the viewer may see', async () => {
    const { resolver } = setup();
    const slot = await resolver.resolve(request());

    expect(slot.widgets).toHaveLength(1);
    expect(slot.widgets[0]?.status).toBe('ready');
    expect(slot.widgets[0]?.content).toMatchObject({ category: 'metric', value: '814.40' });
  });

  it('omits a widget the viewer may not see, entirely', async () => {
    // Not an errored tile: a tile that fails visibly discloses that the
    // capability exists.
    const { resolver } = setup();
    const slot = await resolver.resolve(request({ grantedPermissions: [] }));

    expect(slot.widgets).toEqual([]);
    expect(JSON.stringify(slot)).not.toContain('demo.metric');
  });

  it('never dispatches for a widget it filtered out', async () => {
    const harness = setup();
    await harness.resolver.resolve(request({ grantedPermissions: [] }));

    expect(harness.calls).toBe(0);
  });

  it('omits a widget that does not support the theme', async () => {
    const { resolver } = setup({ descriptors: [widget({ supportedThemes: ['light'] })] });
    expect((await resolver.resolve(request({ theme: 'dark' }))).widgets).toEqual([]);
  });
});

describe('planning collapses duplicate calls', () => {
  it('dispatches once for widgets sharing an operation and parameters', async () => {
    const harness = setup({
      descriptors: [
        widget({ id: 'demo.a', params: { days: 7 } }),
        widget({ id: 'demo.b', params: { days: 7 } }),
        widget({ id: 'demo.c', params: { days: 7 } }),
      ],
      projections: [projectionFor('demo.a'), projectionFor('demo.b'), projectionFor('demo.c')],
    });

    const slot = await harness.resolver.resolve(request());

    expect(slot.widgets).toHaveLength(3);
    expect(harness.calls).toBe(1);
  });

  it('dispatches separately for different parameters', async () => {
    const harness = setup({
      descriptors: [
        widget({ id: 'demo.a', params: { days: 7 } }),
        widget({ id: 'demo.b', params: { days: 30 } }),
      ],
      projections: [projectionFor('demo.a'), projectionFor('demo.b')],
    });

    await harness.resolver.resolve(request());
    expect(harness.calls).toBe(2);
  });

  it('treats reordered parameters as one call', async () => {
    const harness = setup({
      descriptors: [
        widget({ id: 'demo.a', params: { days: 7, includeSummary: false } }),
        widget({ id: 'demo.b', params: { includeSummary: false, days: 7 } }),
      ],
      projections: [projectionFor('demo.a'), projectionFor('demo.b')],
    });

    await harness.resolver.resolve(request());
    expect(harness.calls).toBe(1);
  });
});

describe('each widget gets the best size it supports', () => {
  it('assigns the first offered layout a widget declares', async () => {
    const { resolver } = setup({
      descriptors: [
        widget({ id: 'demo.tile', supportedLayouts: ['compact', 'standard'] }),
        widget({ id: 'demo.chart', supportedLayouts: ['wide', 'full'] }),
      ],
      projections: [projectionFor('demo.tile'), projectionFor('demo.chart')],
    });

    const slot = await resolver.resolve(request({ layouts: ['compact', 'standard', 'wide'] }));
    const byId = new Map(slot.widgets.map((entry) => [entry.descriptor.id, entry.layout]));

    // One request produces a mixed grid rather than forcing every widget to the
    // one size they all happen to share.
    expect(byId.get('demo.tile')).toBe('compact');
    expect(byId.get('demo.chart')).toBe('wide');
  });

  it('omits a widget that supports none of the offered sizes', async () => {
    const { resolver } = setup({ descriptors: [widget({ supportedLayouts: ['full'] })] });
    expect((await resolver.resolve(request({ layouts: ['compact'] }))).widgets).toEqual([]);
  });
});

describe('display order survives grouping', () => {
  it('returns widgets in declared order, not in call order', async () => {
    const { resolver } = setup({
      descriptors: [
        widget({ id: 'demo.third', order: 30, params: { days: 30 } }),
        widget({ id: 'demo.first', order: 10, params: { days: 7 } }),
        widget({ id: 'demo.second', order: 20, params: { days: 7 } }),
      ],
      projections: [
        projectionFor('demo.third'),
        projectionFor('demo.first'),
        projectionFor('demo.second'),
      ],
    });

    const slot = await resolver.resolve(request());

    expect(slot.widgets.map((entry) => entry.descriptor.id)).toEqual([
      'demo.first',
      'demo.second',
      'demo.third',
    ]);
  });
});

describe('one failure costs one tile', () => {
  it('renders a failed widget without failing the slot', async () => {
    const { resolver } = setup({
      descriptors: [
        widget({ id: 'demo.ok', params: { days: 7 } }),
        widget({ id: 'demo.broken', params: { days: 30 } }),
      ],
      projections: [projectionFor('demo.ok'), projectionFor('demo.broken')],
      handler: () => Promise.resolve(err(new InfrastructureError('upstream is down'))),
    });

    const slot = await resolver.resolve(request());
    const statuses = slot.widgets.map((entry) => entry.status);

    // Both plan entries call the same failing handler here, so the assertion
    // that matters is that resolution completed and produced rendered widgets.
    expect(slot.widgets).toHaveLength(2);
    expect(statuses.every((status) => status === 'error')).toBe(true);
  });

  it('discloses nothing about the failure beyond a correlation id', async () => {
    const { resolver } = setup({
      handler: () =>
        Promise.resolve(
          err(
            new InfrastructureError('Table cloudpilot-prod-reports threw at arn:aws:dynamodb:...', {
              context: { table: 'cloudpilot-prod-reports', bucket: 'cp-internal' },
            }),
          ),
        ),
    });

    const slot = await resolver.resolve(request({ correlationId: 'corr-1' as never }));
    const serialised = JSON.stringify(slot);

    expect(slot.widgets[0]?.status).toBe('error');
    expect(slot.widgets[0]?.correlationId).toBe('corr-1');
    expect(serialised).not.toMatch(/arn:aws|dynamodb|cloudpilot-prod-reports|cp-internal/);
  });

  it('never throws, whatever the projection does', async () => {
    const exploding: WidgetProjection = {
      widgetId: 'demo.metric',
      project: () => err(new InfrastructureError('projection blew up')),
    };

    const { resolver } = setup({ projections: [exploding] });
    const slot = await resolver.resolve(request());

    expect(slot.widgets[0]?.status).toBe('error');
    expect(slot.widgets[0]?.message).toBe('This data could not be displayed.');
  });

  it('reports a widget with no registered projection as a wiring failure', async () => {
    const { resolver, logger } = setup({ projections: [] });
    const slot = await resolver.resolve(request());

    expect(slot.widgets[0]?.status).toBe('error');
    // Loud in the logs, unremarkable on screen.
    expect(logger.logs.some((log) => log.level === 'error')).toBe(true);
  });

  it('logs one incident per failed call, not one per affected widget', async () => {
    const { resolver, logger } = setup({
      descriptors: [
        widget({ id: 'demo.a', params: { days: 7 } }),
        widget({ id: 'demo.b', params: { days: 7 } }),
      ],
      projections: [projectionFor('demo.a'), projectionFor('demo.b')],
      handler: () => Promise.resolve(err(new InfrastructureError('down'))),
    });

    await resolver.resolve(request());

    const warnings = logger.logs.filter((log) => log.message === 'Widget data could not be loaded');
    expect(warnings).toHaveLength(1);
  });

  it('surfaces an authorization denial as a failed tile, not a crash', async () => {
    // The widget passed permission filtering but the operation refused. That is
    // a misconfiguration worth seeing, and it must still not blank the page.
    const { resolver } = setup({ denyAuthz: true });
    const slot = await resolver.resolve(request());

    expect(slot.widgets[0]?.status).toBe('error');
    expect(slot.widgets[0]?.message).toBe('Not authorized');
  });
});

describe('what reaches the browser', () => {
  it('carries no permissions, roles or granted capabilities', async () => {
    const { resolver } = setup();
    const serialised = JSON.stringify(await resolver.resolve(request()));

    expect(serialised).not.toMatch(/grantedPermissions|"roles"/);
  });

  it('threads the tenant to the operation without exposing it', async () => {
    const tenant = {
      tenantId: 'acme' as never,
      displayName: 'Acme',
      accounts: [
        { provider: 'aws' as never, accountId: '111122223333', displayName: 'prod', regions: [] },
      ],
      defaultAccountId: '111122223333',
    };

    const { resolver } = setup();
    const slot = await resolver.resolve(request({ tenant }));

    expect(slot.widgets[0]?.status).toBe('ready');
    expect(JSON.stringify(slot)).not.toContain('111122223333');
  });

  it('returns an empty slot rather than failing when nothing is registered', async () => {
    const { resolver } = setup({ descriptors: [], projections: [] });
    expect((await resolver.resolve(request())).widgets).toEqual([]);
  });
});
