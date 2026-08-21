import {
  PluginHost,
  createTestHarness,
  type PluginDefinition,
  type StoragePort,
} from '@cloudpilot/kernel';
import { InfrastructureError, err } from '@cloudpilot/shared';
import { SemVer } from '@cloudpilot/shared';
import type { PluginId } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import { examplePlugin } from './plugin.js';

/**
 * These tests run with **no AWS account, no credentials, no network and no LLM
 * provider**. That is the practical payoff of the port layer, and asserting it
 * here keeps the claim honest.
 */

const version = (value: string): SemVer => {
  const parsed = SemVer.parse(value);
  if (!parsed.ok) throw new Error(`bad fixture: ${value}`);
  return parsed.value;
};

function hostFor(
  plugin: PluginDefinition,
  options: { bindCache?: boolean; previous?: SemVer } = {},
): { host: PluginHost; harness: ReturnType<typeof createTestHarness> } {
  const bindings = new Map<string, unknown>();
  const harness = createTestHarness({ pluginId: 'example', bindings });

  if (options.bindCache === true) bindings.set('data.cache', harness.cache);

  const host = new PluginHost({
    platformVersion: version('0.1.0'),
    resolvePort: (token) => (token.key === 'data.storage' ? harness.storage : undefined),
    createContext: () => harness.context,
    previousVersionOf: () => options.previous,
  });

  return { host, harness };
}

describe('example plugin manifest', () => {
  it('declares complete enterprise metadata', () => {
    expect(examplePlugin.id).toBe('example');
    expect(examplePlugin.name).toBe('Example Plugin');
    expect(examplePlugin.version.toString()).toBe('1.0.0');
    expect(examplePlugin.license).toBe('Apache-2.0');
    expect(examplePlugin.author.name).toBe('CloudPilot AI');
    expect(examplePlugin.description.length).toBeGreaterThan(0);
    expect(examplePlugin.minimumPlatformVersion.toString()).toBe('0.1.0');
  });

  it('justifies every permission it requests', () => {
    for (const permission of examplePlugin.permissions) {
      expect(permission.reason.length).toBeGreaterThan(10);
      expect(permission.action).toMatch(/^[a-z][a-z0-9]*(:[A-Za-z0-9_*-]+)+$/);
    }
  });

  it('separates required from optional ports', () => {
    expect(examplePlugin.requiredPorts.map((p) => p.key)).toEqual(['data.storage']);
    expect(examplePlugin.optionalPorts.map((p) => p.key)).toEqual(['data.cache']);
  });
});

describe('example plugin lifecycle', () => {
  it('completes a full load → register → start → stop cycle', async () => {
    const { host } = hostFor(examplePlugin);

    expect((await host.load(examplePlugin)).ok).toBe(true);
    expect((await host.register(examplePlugin.id)).ok).toBe(true);
    expect((await host.start(examplePlugin.id)).ok).toBe(true);
    expect((await host.stop(examplePlugin.id)).ok).toBe(true);

    expect(host.get(examplePlugin.id)?.state).toBe('stopped');
  });

  it('persists state on start', async () => {
    const { host, harness } = hostFor(examplePlugin);

    await host.load(examplePlugin);
    await host.register(examplePlugin.id);
    await host.start(examplePlugin.id);

    const listed = await harness.storage.list(harness.context.namespace, '');
    expect(listed.ok && listed.value.items).toContain('lifecycle-state');
  });

  it('runs onUpgrade when the persisted version differs', async () => {
    const { host, harness } = hostFor(examplePlugin, { previous: version('0.9.0') });

    await host.load(examplePlugin);

    const migrationLog = harness.logger.logs.find((log) =>
      log.message.includes('Migrating example plugin state'),
    );
    expect(migrationLog?.fields).toMatchObject({ from: '0.9.0', to: '1.0.0' });
  });

  it('is safe to stop twice', async () => {
    const { host } = hostFor(examplePlugin);
    await host.load(examplePlugin);

    expect((await host.stop(examplePlugin.id)).ok).toBe(true);
    expect((await host.stop(examplePlugin.id)).ok).toBe(true);
  });
});

describe('example plugin contributions', () => {
  it('registers one operation exposed over three transports from a single definition', async () => {
    const { host } = hostFor(examplePlugin);
    await host.load(examplePlugin);

    const registration = await host.register(examplePlugin.id);
    expect(registration.ok).toBe(true);
    if (!registration.ok) return;

    const [operation] = registration.value.operations;
    expect(operation?.id).toBe('example.echo');
    expect(Object.keys(operation?.exposure ?? {}).sort()).toEqual(['cli', 'mcp', 'rest']);
  });

  it('exposes only transports the manifest declares', async () => {
    const { host } = hostFor(examplePlugin);
    await host.load(examplePlugin);

    const registration = await host.register(examplePlugin.id);
    if (!registration.ok) throw new Error('registration failed');

    const declared = new Set(examplePlugin.transports);
    for (const operation of registration.value.operations) {
      for (const transport of Object.keys(operation.exposure)) {
        expect(declared.has(transport as never)).toBe(true);
      }
    }
  });

  it('contributes a dashboard widget as pure JSON, with no framework import', async () => {
    const { host } = hostFor(examplePlugin);
    await host.load(examplePlugin);

    const registration = await host.register(examplePlugin.id);
    if (!registration.ok) throw new Error('registration failed');

    expect(registration.value.ui[0]).toMatchObject({
      id: 'example.echo-tile',
      slot: 'dashboard',
      category: 'metric',
      operationId: 'example.echo',
    });

    // Metadata only. A component, a class name or a render function here would
    // drag a rendering concern into a plugin that must stay framework-free.
    expect(registration.value.ui[0]).not.toHaveProperty('component');
    expect(registration.value.ui[0]).not.toHaveProperty('render');
  });

  it('runs its operation handler without any transport involved', async () => {
    const { host, harness } = hostFor(examplePlugin);
    await host.load(examplePlugin);

    const registration = await host.register(examplePlugin.id);
    if (!registration.ok) throw new Error('registration failed');

    const operation = registration.value.operations[0];
    if (operation === undefined) throw new Error('no operation registered');

    const result = await operation.handle(
      { message: 'world' },
      {
        principal: { id: 'tester', type: 'user', roles: [] },
        correlationId: 'corr-1' as never,
        logger: harness.logger,
        transport: 'cli',
      },
    );

    expect(result.ok && (result.value as { message: string }).message).toBe('hello: world');
  });

  it('validates an incoming event against its own schema, not the producer types', async () => {
    const { host, harness } = hostFor(examplePlugin);
    await host.load(examplePlugin);

    const registration = await host.register(examplePlugin.id);
    if (!registration.ok) throw new Error('registration failed');

    for (const subscription of registration.value.subscriptions) {
      harness.events.subscribe(subscription);
    }

    await harness.events.publish({
      name: 'example.thing.happened',
      version: 1,
      source: 'producer' as PluginId,
      occurredAt: '2026-08-05T00:00:00.000Z' as never,
      correlationId: 'corr-1' as never,
      payload: { wrong: 'shape' },
    });

    // Rejected rather than delivered — the consumer-driven contract working.
    expect(harness.events.rejected).toHaveLength(1);
  });
});

describe('example plugin configuration', () => {
  it('uses the configured greeting', async () => {
    const harness = createTestHarness({ pluginId: 'example', config: { greeting: 'hi' } });
    const host = new PluginHost({
      platformVersion: version('0.1.0'),
      resolvePort: (token) => (token.key === 'data.storage' ? harness.storage : undefined),
      createContext: () => harness.context,
    });

    await host.load(examplePlugin);
    const registration = await host.register(examplePlugin.id);
    if (!registration.ok) throw new Error('registration failed');

    const operation = registration.value.operations[0];
    const result = await operation?.handle(
      { message: 'there' },
      {
        principal: { id: 't', type: 'user', roles: [] },
        correlationId: 'c' as never,
        logger: harness.logger,
        transport: 'rest',
      },
    );

    expect(result?.ok === true && (result.value as { message: string }).message).toBe('hi: there');
  });

  it('refuses to load when the greeting is configured empty', async () => {
    // onLoad's fail-fast branch: a bad configuration is caught while the
    // failure is still cheap and attributable to this plugin.
    const harness = createTestHarness({ pluginId: 'example', config: { greeting: '' } });
    const host = new PluginHost({
      platformVersion: version('0.1.0'),
      resolvePort: (token) => (token.key === 'data.storage' ? harness.storage : undefined),
      createContext: () => harness.context,
    });

    const result = await host.load(examplePlugin);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toMatch(/greeting/);
  });

  it('delivers an event whose payload satisfies the declared schema', async () => {
    const { host, harness } = hostFor(examplePlugin);
    await host.load(examplePlugin);

    const registration = await host.register(examplePlugin.id);
    if (!registration.ok) throw new Error('registration failed');

    for (const subscription of registration.value.subscriptions) {
      harness.events.subscribe(subscription);
    }

    await harness.events.publish({
      name: 'example.thing.happened',
      version: 1,
      source: 'producer' as PluginId,
      occurredAt: '2026-08-05T00:00:00.000Z' as never,
      correlationId: 'corr-1' as never,
      payload: { total: 99 },
    });

    expect(harness.events.rejected).toHaveLength(0);
    expect(harness.logger.logs.some((log) => log.fields['total'] === 99)).toBe(true);
  });

  it('registers a disabled heartbeat schedule', async () => {
    const { host } = hostFor(examplePlugin);
    await host.load(examplePlugin);

    const registration = await host.register(examplePlugin.id);
    if (!registration.ok) throw new Error('registration failed');

    expect(registration.value.schedules[0]).toMatchObject({
      name: 'example-heartbeat',
      enabled: false,
    });
  });
});

/** A StoragePort whose reads always fail, for exercising degraded paths. */
function brokenStorage(): StoragePort {
  const failure = (): Promise<never> =>
    Promise.resolve(err(new InfrastructureError('storage unavailable'))) as Promise<never>;

  return {
    get: failure,
    put: failure,
    delete: failure,
    list: failure,
    exists: failure,
  };
}

describe('example plugin under storage failure', () => {
  function hostWithBrokenStorage(): { host: PluginHost } {
    const harness = createTestHarness({ pluginId: 'example' });
    const storage = brokenStorage();

    return {
      host: new PluginHost({
        platformVersion: version('0.1.0'),
        resolvePort: (token) => (token.key === 'data.storage' ? storage : undefined),
        createContext: () => ({ ...harness.context, data: { ...harness.context.data, storage } }),
      }),
    };
  }

  it('propagates a storage failure out of onStart rather than starting broken', async () => {
    const { host } = hostWithBrokenStorage();

    await host.load(examplePlugin);
    await host.register(examplePlugin.id);
    const started = await host.start(examplePlugin.id);

    expect(started.ok).toBe(false);
    expect(host.get(examplePlugin.id)?.state).toBe('failed');
  });

  it('reports unhealthy when its storage check fails', async () => {
    const { host } = hostWithBrokenStorage();
    await host.load(examplePlugin);

    const health = await host.health(examplePlugin.id, '2026-08-05T00:00:00.000Z');

    expect(health.status).toBe('unhealthy');
    expect(health.checks.find((c) => c.name === 'storage')?.status).toBe('unhealthy');
  });
});

describe('example plugin health', () => {
  it('reports degraded when the optional cache port is unbound', async () => {
    const { host } = hostFor(examplePlugin, { bindCache: false });
    await host.load(examplePlugin);

    const health = await host.health(examplePlugin.id, '2026-08-05T00:00:00.000Z');

    expect(health.status).toBe('degraded');
    expect(health.checks.find((c) => c.name === 'cache')?.status).toBe('degraded');
    expect(health.checks.find((c) => c.name === 'storage')?.status).toBe('healthy');
  });

  it('reports healthy when every optional port is bound', async () => {
    const { host } = hostFor(examplePlugin, { bindCache: true });
    await host.load(examplePlugin);

    const health = await host.health(examplePlugin.id, '2026-08-05T00:00:00.000Z');
    expect(health.status).toBe('healthy');
  });
});
