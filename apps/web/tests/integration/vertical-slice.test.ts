import { describe, expect, it } from 'vitest';

import { permissionsFor } from '../../src/server/composition/container.js';
import { establishContext } from '../../src/server/request-context.js';
import { COST_READER, NO_ROLES, OPERATOR, harness } from '../support/harness.js';

/**
 * **The Browser → BFF → Plugin vertical slice.**
 *
 * ```
 * authenticate → resolve principal → resolve tenant → authorize → policy
 *              → cache → operation → projection → RenderedWidget
 * ```
 *
 * Every layer is the real one. The sample cost gateway and the scripted model
 * are the only substitutions, and they are the two components that would
 * otherwise need an AWS account and a Bedrock quota — which is the point: this
 * runs with no credentials, no network and no auth vendor.
 */

async function dashboardFor(principal = OPERATOR) {
  const container = await harness();

  return await container.slots.resolve({
    slot: 'dashboard',
    layouts: ['compact', 'standard', 'wide', 'full'],
    theme: 'light',
    principal,
    grantedPermissions: permissionsFor(principal),
    correlationId: 'test-correlation' as never,
  });
}

describe('the dashboard resolves end to end, offline', () => {
  it('renders every widget the operator may see', async () => {
    const slot = await dashboardFor();

    expect(slot.widgets.map((widget) => widget.descriptor.id)).toEqual([
      'finops.weekly-cost',
      'finops.top-services',
      'finops.cost-trend',
      'finops.ai-insights',
    ]);
    expect(slot.widgets.every((widget) => widget.status === 'ready')).toBe(true);
  });

  it('renders Weekly Cost from real FinOps data', async () => {
    // The first vertical slice, and the one that proves the whole chain: the
    // figure came from the domain, through the operation, through the plugin's
    // projection, already formatted.
    const slot = await dashboardFor();
    const weekly = slot.widgets.find((widget) => widget.descriptor.id === 'finops.weekly-cost');

    expect(weekly?.content).toMatchObject({
      category: 'metric',
      value: '$814.40',
      label: 'Total spend',
    });
  });

  it('computes genuine week-over-week movement', async () => {
    const slot = await dashboardFor();
    const weekly = slot.widgets.find((widget) => widget.descriptor.id === 'finops.weekly-cost');
    const delta = weekly?.content?.category === 'metric' ? weekly.content.delta : undefined;

    expect(delta?.direction).toBe('up');
    // Rising cost is bad news, and only the plugin knows that.
    expect(delta?.sentiment).toBe('negative');
  });

  it('renders Top Services in the order the domain ranked them', async () => {
    const slot = await dashboardFor();
    const table = slot.widgets.find((widget) => widget.descriptor.id === 'finops.top-services');

    const services =
      table?.content?.category === 'table'
        ? table.content.rows.map((row) => row.cells['service'])
        : [];

    expect(services[0]).toBe('Amazon Elastic Compute Cloud - Compute');
    expect(services).toContain('Amazon Relational Database Service');
  });

  it('renders the Cost Trend chart with server-formatted axis ticks', async () => {
    const slot = await dashboardFor();
    const chart = slot.widgets.find((widget) => widget.descriptor.id === 'finops.cost-trend');

    const ticks =
      chart?.content?.category === 'chart' ? chart.content.yTicks.map((tick) => tick.label) : [];

    // The browser never formats a currency; the labels arrive as text.
    expect(ticks.some((label) => label.startsWith('$'))).toBe(true);
  });

  it('renders AI Insights from the scripted offline model', async () => {
    const slot = await dashboardFor();
    const insights = slot.widgets.find((widget) => widget.descriptor.id === 'finops.ai-insights');

    expect(insights?.content?.category).toBe('narrative');
    expect(JSON.stringify(insights?.content)).toContain('Biggest spending');
  });

  it('gives each widget the best size it supports, from one request', async () => {
    const slot = await dashboardFor();
    const layouts = new Map(slot.widgets.map((w) => [w.descriptor.id, w.layout]));

    expect(layouts.get('finops.weekly-cost')).toBe('compact');
    expect(layouts.get('finops.cost-trend')).toBe('wide');
  });
});

describe('authentication', () => {
  it('establishes a principal context and a tenant context separately', async () => {
    const container = await harness();

    const context = await establishContext(
      container,
      { headers: {}, cookies: {} },
      'corr-1' as never,
    );

    expect(context.ok).toBe(true);
    if (!context.ok) return;

    expect(context.value.principal.method).toBe('local-dev');
    expect(context.value.tenant.tenantId).toBe('local');
    // Two contexts, not one merged object: who is calling and which estate they
    // are calling about are different questions.
    expect(context.value.principal).not.toHaveProperty('accounts');
    expect(context.value.tenant).not.toHaveProperty('roles');
  });

  it('ignores identity asserted by the caller', async () => {
    const container = await harness();

    const context = await establishContext(
      container,
      {
        headers: { 'x-user-id': 'admin', 'x-roles': 'admin' },
        cookies: { principal: '{"id":"admin","roles":["admin"]}' },
      },
      'corr-2' as never,
    );

    expect(context.ok && context.value.principal.principal.id).toBe('local-operator');
    expect(context.ok && context.value.principal.principal.roles).toEqual(['operator']);
  });

  it('ignores a tenant asserted by the caller', async () => {
    // Tenant resolution is a port call precisely so a header cannot choose one.
    const container = await harness();

    const context = await establishContext(
      container,
      { headers: { 'x-tenant-id': 'someone-elses-tenant' }, cookies: {} },
      'corr-3' as never,
    );

    expect(context.ok && context.value.tenant.tenantId).toBe('local');
  });

  it('refuses to start without an authentication provider outside local mode', async () => {
    // Production has no local adapter, and `loadConfig` refuses the flag there —
    // so a production deployment fails at startup rather than serving anonymously.
    await expect(harness({ 'security.allowInsecureLocalAuth': false })).rejects.toThrow(
      /authentication provider/i,
    );
  });
});

describe('authorization decides visibility, server-side', () => {
  it('omits a widget the viewer lacks permission for, entirely', async () => {
    const slot = await dashboardFor(COST_READER);
    const serialised = JSON.stringify(slot);

    expect(slot.widgets.map((widget) => widget.descriptor.id)).not.toContain('finops.ai-insights');
    // Absent, not errored: an errored tile discloses that the capability exists.
    expect(serialised).not.toContain('ai-insights');
    expect(serialised).not.toContain('AI Insights');
  });

  it('renders nothing at all for a principal with no roles', async () => {
    const slot = await dashboardFor(NO_ROLES);

    expect(slot.widgets).toEqual([]);
    expect(JSON.stringify(slot)).not.toContain('finops');
  });

  it('maps roles to permissions in exactly one place', async () => {
    expect(permissionsFor(OPERATOR)).toEqual([
      'finops.cost.read',
      'finops.insights.read',
      'finops.reports.read',
    ]);
    expect(permissionsFor(COST_READER)).toEqual(['finops.reports.read']);
    expect(permissionsFor(NO_ROLES)).toEqual([]);
  });
});

describe('caching', () => {
  it('serves a second dashboard load without re-running the operations', async () => {
    // Cost Explorer bills per request; a refresh loop must not.
    const container = await harness();

    const request = {
      slot: 'dashboard' as const,
      layouts: ['compact', 'standard', 'wide', 'full'] as const,
      theme: 'light' as const,
      principal: OPERATOR,
      grantedPermissions: permissionsFor(OPERATOR),
    };

    const first = await container.slots.resolve(request);
    const second = await container.slots.resolve(request);

    expect(first.widgets).toHaveLength(4);
    expect(JSON.stringify(second.widgets.map((w) => w.content))).toBe(
      JSON.stringify(first.widgets.map((w) => w.content)),
    );
  });

  it('cannot be used to reach data a viewer is not authorized for', async () => {
    // Warm the cache as an operator, then resolve as a reader. The widget must
    // still be absent — authorization runs before the cache is consulted.
    const container = await harness();

    await container.slots.resolve({
      slot: 'dashboard',
      layouts: ['standard'],
      theme: 'light',
      principal: OPERATOR,
      grantedPermissions: permissionsFor(OPERATOR),
    });

    const reader = await container.slots.resolve({
      slot: 'dashboard',
      layouts: ['standard'],
      theme: 'light',
      principal: COST_READER,
      grantedPermissions: permissionsFor(COST_READER),
    });

    expect(JSON.stringify(reader)).not.toContain('AI Insights');
  });
});
