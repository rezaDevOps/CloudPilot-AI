import { ok, err, ValidationError } from '@cloudpilot/shared';
import type { PluginId, WidgetContent } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import { WidgetProjectionRegistry, type WidgetProjection } from './widget-projection.js';

/**
 * The registry that lets a plugin supply behaviour the platform cannot read.
 *
 * It stores functions it has no way to interpret. Every test here is therefore
 * about *bookkeeping* — that the right function comes back, that a clash is
 * refused, that a missing one is reported — because the platform's entire
 * relationship with a projection is looking it up and calling it.
 */

const metric: WidgetContent = { category: 'metric', value: '$1.00', label: 'Spend' };

function projection(widgetId: string, content: WidgetContent = metric): WidgetProjection {
  return { widgetId, project: () => ok(content) };
}

describe('registration', () => {
  it('stores a projection and hands it back by widget id', () => {
    const registry = new WidgetProjectionRegistry();
    registry.register('finops' as PluginId, projection('finops.weekly-cost'));

    const found = registry.get('finops.weekly-cost');
    expect(found.ok && found.value.project({}).ok).toBe(true);
  });

  it('refuses a duplicate, naming both plugins', () => {
    // Two plugins projecting the same widget id means one silently wins, and
    // which one depends on registration order.
    const registry = new WidgetProjectionRegistry();
    registry.register('finops' as PluginId, projection('shared.widget'));

    const clash = registry.register('security' as PluginId, projection('shared.widget'));

    expect(clash.ok).toBe(false);
    expect(!clash.ok && clash.error.context).toMatchObject({
      existingPlugin: 'finops',
      attemptedPlugin: 'security',
    });
  });

  it('stops registering on the first clash', () => {
    const registry = new WidgetProjectionRegistry();
    registry.register('finops' as PluginId, projection('a'));

    const result = registry.registerAll('other' as PluginId, [projection('a'), projection('b')]);

    expect(result.ok).toBe(false);
    expect(registry.has('b')).toBe(false);
  });

  it('registers a whole plugin at once', () => {
    const registry = new WidgetProjectionRegistry();
    const result = registry.registerAll('finops' as PluginId, [projection('a'), projection('b')]);

    expect(result.ok).toBe(true);
    expect(registry.size).toBe(2);
    expect(registry.widgetIds()).toEqual(['a', 'b']);
  });
});

describe('lookup', () => {
  it('reports a widget with no projection rather than returning nothing', () => {
    // Silently returning undefined would render an empty card forever, which
    // looks like a data problem and is actually a wiring problem.
    const registry = new WidgetProjectionRegistry();
    const found = registry.get('finops.missing');

    expect(found.ok).toBe(false);
    expect(!found.ok && found.error.code).toBe('NOT_FOUND');
    expect(!found.ok && found.error.context).toMatchObject({ widget: 'finops.missing' });
  });

  it('answers `has` without constructing an error', () => {
    const registry = new WidgetProjectionRegistry();
    registry.register('finops' as PluginId, projection('present'));

    expect(registry.has('present')).toBe(true);
    expect(registry.has('absent')).toBe(false);
  });

  it('starts empty', () => {
    const registry = new WidgetProjectionRegistry();
    expect(registry.size).toBe(0);
    expect(registry.widgetIds()).toEqual([]);
  });
});

describe('the platform never interprets what it stores', () => {
  it('passes a failing projection through unchanged', () => {
    // A malformed payload is the plugin's verdict, not the registry's. It
    // becomes one failed tile; the registry adds no opinion.
    const failing: WidgetProjection = {
      widgetId: 'finops.broken',
      project: () => err(new ValidationError('cannot project this payload')),
    };

    const registry = new WidgetProjectionRegistry();
    registry.register('finops' as PluginId, failing);

    const found = registry.get('finops.broken');
    const projected = found.ok ? found.value.project({ anything: true }) : undefined;

    expect(projected?.ok).toBe(false);
    expect(projected?.ok === false && projected.error.message).toMatch(/cannot project/);
  });

  it('hands the output through without inspecting it', () => {
    let received: unknown;
    const registry = new WidgetProjectionRegistry();
    registry.register('finops' as PluginId, {
      widgetId: 'finops.echo',
      project: (output) => {
        received = output;
        return ok(metric);
      },
    });

    const found = registry.get('finops.echo');
    if (!found.ok) throw new Error('not registered');
    found.value.project({ total: '1.00', nested: { deep: true } });

    expect(received).toEqual({ total: '1.00', nested: { deep: true } });
  });
});
