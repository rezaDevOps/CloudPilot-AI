import type { OperationId, PluginId } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import {
  WidgetRegistry,
  widgetDescriptorSchema,
  type WidgetDescriptor,
  type WidgetQuery,
} from './widget.js';

function widget(overrides: Partial<WidgetDescriptor> = {}): WidgetDescriptor {
  return {
    id: 'finops.weekly-cost',
    version: 1,
    title: 'Weekly Cost',
    description: 'Total AWS spend across the last seven days',
    category: 'metric',
    permissions: ['finops.reports.read'],
    supportedLayouts: ['compact', 'standard', 'wide', 'full'],
    supportedThemes: ['light', 'dark'],
    slot: 'dashboard',
    operationId: 'finops.reports.weekly.get' as OperationId,
    ...overrides,
  };
}

function query(overrides: Partial<WidgetQuery> = {}): WidgetQuery {
  return {
    slot: 'dashboard',
    layout: 'standard',
    theme: 'light',
    grantedPermissions: ['finops.reports.read'],
    ...overrides,
  };
}

describe('metadata validation', () => {
  it('accepts a complete descriptor', () => {
    const registry = new WidgetRegistry();
    expect(registry.register('finops' as PluginId, widget()).ok).toBe(true);
  });

  it.each([
    ['FinOps.Cost', 'uppercase id'],
    ['1finops', 'leading digit'],
    ['fin ops', 'space'],
  ])('rejects the widget id %s (%s)', (id) => {
    const registry = new WidgetRegistry();
    expect(registry.register('finops' as PluginId, widget({ id })).ok).toBe(false);
  });

  it('rejects an empty description, which a widget picker would show blank', () => {
    const registry = new WidgetRegistry();
    expect(registry.register('finops' as PluginId, widget({ description: '' })).ok).toBe(false);
  });

  it('rejects a widget supporting no layout', () => {
    const registry = new WidgetRegistry();
    expect(registry.register('finops' as PluginId, widget({ supportedLayouts: [] })).ok).toBe(
      false,
    );
  });

  it('rejects a widget supporting no theme', () => {
    const registry = new WidgetRegistry();
    expect(registry.register('finops' as PluginId, widget({ supportedThemes: [] })).ok).toBe(false);
  });

  it('rejects an unknown category', () => {
    const registry = new WidgetRegistry();
    const result = registry.register(
      'finops' as PluginId,
      widget({ category: 'sparkline' as never }),
    );

    expect(result.ok).toBe(false);
  });

  it('rejects a zero or negative version', () => {
    const registry = new WidgetRegistry();
    expect(registry.register('finops' as PluginId, widget({ version: 0 })).ok).toBe(false);
  });

  it('reports every metadata problem at once', () => {
    const registry = new WidgetRegistry();
    const result = registry.register(
      'finops' as PluginId,
      widget({ id: 'BAD', description: '', supportedLayouts: [] }),
    );

    const issues = result.ok ? [] : (result.error.context['issues'] as string[]);
    expect(issues.length).toBeGreaterThanOrEqual(3);
  });

  it('exposes the schema for hosts that validate before registering', () => {
    expect(widgetDescriptorSchema.safeParse(widget()).success).toBe(true);
  });
});

describe('registration', () => {
  it('rejects a duplicate id, naming both plugins', () => {
    // Widget ids appear in persisted user layouts, so shadowing would silently
    // change what an existing dashboard displays.
    const registry = new WidgetRegistry();
    registry.register('finops' as PluginId, widget());

    const clash = registry.register('security' as PluginId, widget());

    expect(clash.ok).toBe(false);
    expect(!clash.ok && clash.error.context).toMatchObject({
      existingPlugin: 'finops',
      attemptedPlugin: 'security',
    });
  });

  it('stops registering on the first invalid descriptor', () => {
    const registry = new WidgetRegistry();

    const result = registry.registerAll('finops' as PluginId, [
      widget(),
      widget({ id: 'second', description: '' }),
    ]);

    expect(result.ok).toBe(false);
    expect(registry.size).toBe(1);
  });

  it('reports an unknown widget', () => {
    expect(new WidgetRegistry().get('nope.missing').ok).toBe(false);
  });
});

describe('metadata-driven resolution', () => {
  function registryWith(...descriptors: readonly WidgetDescriptor[]): WidgetRegistry {
    const registry = new WidgetRegistry();
    registry.registerAll('finops' as PluginId, descriptors);
    return registry;
  }

  it('returns widgets for the requested slot only', () => {
    const registry = registryWith(
      widget(),
      widget({ id: 'finops.report', slot: 'reports', supportedLayouts: ['full'] }),
    );

    expect(registry.resolve(query()).map((entry) => entry.descriptor.id)).toEqual([
      'finops.weekly-cost',
    ]);
  });

  it('omits a widget the viewer lacks permission for', () => {
    // Omitted entirely, not rendered empty: an errored tile would itself
    // disclose that the capability exists.
    const registry = registryWith(
      widget(),
      widget({ id: 'finops.insights', permissions: ['finops.insights.read'] }),
    );

    const resolved = registry.resolve(query({ grantedPermissions: ['finops.reports.read'] }));

    expect(resolved.map((entry) => entry.descriptor.id)).toEqual(['finops.weekly-cost']);
  });

  it('requires every declared permission, not just one', () => {
    const registry = registryWith(
      widget({ permissions: ['finops.reports.read', 'finops.insights.read'] }),
    );

    expect(registry.resolve(query({ grantedPermissions: ['finops.reports.read'] }))).toEqual([]);
    expect(
      registry.resolve(
        query({ grantedPermissions: ['finops.reports.read', 'finops.insights.read'] }),
      ),
    ).toHaveLength(1);
  });

  it('omits a widget that cannot render well at the requested size', () => {
    // A table at `compact` would truncate to uselessness.
    const registry = registryWith(widget({ supportedLayouts: ['wide', 'full'] }));

    expect(registry.resolve(query({ layout: 'compact' }))).toEqual([]);
    expect(registry.resolve(query({ layout: 'wide' }))).toHaveLength(1);
  });

  it('omits a widget that does not support the active theme', () => {
    const registry = registryWith(widget({ supportedThemes: ['light'] }));

    expect(registry.resolve(query({ theme: 'dark' }))).toEqual([]);
    expect(registry.resolve(query({ theme: 'light' }))).toHaveLength(1);
  });

  it('orders by declared order, then id for stability', () => {
    const registry = registryWith(
      widget({ id: 'finops.c', order: 20 }),
      widget({ id: 'finops.a', order: 10 }),
      widget({ id: 'finops.b', order: 10 }),
    );

    expect(registry.resolve(query()).map((entry) => entry.descriptor.id)).toEqual([
      'finops.a',
      'finops.b',
      'finops.c',
    ]);
  });

  it('places an unordered widget last rather than first', () => {
    const registry = registryWith(
      widget({ id: 'finops.unordered' }),
      widget({ id: 'finops.first', order: 1 }),
    );

    expect(registry.resolve(query()).map((entry) => entry.descriptor.id)).toEqual([
      'finops.first',
      'finops.unordered',
    ]);
  });
});

describe('host affordances', () => {
  it('lists every permission any widget needs, so a host resolves grants once', () => {
    const registry = new WidgetRegistry();
    registry.registerAll('finops' as PluginId, [
      widget(),
      widget({ id: 'finops.insights', permissions: ['finops.insights.read'] }),
    ]);

    expect(registry.requiredPermissions()).toEqual(['finops.insights.read', 'finops.reports.read']);
  });

  it('lists the operations resolved widgets will call, for prefetching', () => {
    const registry = new WidgetRegistry();
    registry.registerAll('finops' as PluginId, [widget(), widget({ id: 'finops.other' })]);

    // Deduplicated: two widgets backed by one operation prefetch once.
    expect(registry.operationsFor(query())).toEqual(['finops.reports.weekly.get']);
  });

  it('holds no rendering concern whatsoever', () => {
    // The registry answers "which widgets, for whom, at what size" from
    // metadata; `packages/ui` binds a component per category.
    const registry = new WidgetRegistry();
    registry.register('finops' as PluginId, widget());

    const [resolved] = registry.resolve(query());
    expect(resolved?.descriptor).not.toHaveProperty('component');
    expect(resolved?.descriptor).not.toHaveProperty('render');
  });
});
