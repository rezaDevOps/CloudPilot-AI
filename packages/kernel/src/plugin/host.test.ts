import { ConfigurationError, SemVer, err, ok, type CloudPilotError } from '@cloudpilot/shared';
import type { PluginId, Result } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import { STORAGE_PORT } from '../ports/data.js';
import { createPortToken } from '../ports/token.js';
import { createTestHarness } from '../testing/context.js';
import type { PluginContext } from './context.js';
import type { PluginDefinition, PluginRegistration } from './definition.js';
import { PluginHost } from './host.js';

const version = (value: string): SemVer => {
  const parsed = SemVer.parse(value);
  if (!parsed.ok) throw new Error(`bad fixture version: ${value}`);
  return parsed.value;
};

const emptyRegistration: PluginRegistration = {
  agents: [],
  operations: [],
  subscriptions: [],
  schedules: [],
  ui: [],
};

function definition(overrides: Partial<PluginDefinition> = {}): PluginDefinition {
  return {
    id: 'example' as PluginId,
    name: 'Example',
    version: version('1.0.0'),
    description: 'A plugin used for testing the host',
    author: { name: 'CloudPilot' },
    license: 'Apache-2.0',
    minimumPlatformVersion: version('0.1.0'),
    requiredPorts: [],
    optionalPorts: [],
    permissions: [],
    capabilities: [],
    transports: ['rest'],
    register: () => Promise.resolve(ok(emptyRegistration)),
    ...overrides,
  };
}

function createHost(
  options: {
    platformVersion?: string;
    boundPorts?: ReadonlySet<string>;
    previousVersions?: ReadonlyMap<string, SemVer>;
  } = {},
): { host: PluginHost; context: PluginContext } {
  const harness = createTestHarness();
  const bound = options.boundPorts;

  const host = new PluginHost({
    platformVersion: version(options.platformVersion ?? '1.0.0'),
    resolvePort: (token) => (bound === undefined || bound.has(token.key) ? {} : undefined),
    createContext: () => harness.context,
    previousVersionOf: (id) => options.previousVersions?.get(id),
  });

  return { host, context: harness.context };
}

describe('PluginHost lifecycle ordering', () => {
  it('runs hooks in the documented order', async () => {
    const calls: string[] = [];
    const previous = new Map([['example', version('0.9.0')]]);

    const { host } = createHost({ previousVersions: previous });

    const plugin = definition({
      onUpgrade: () => {
        calls.push('onUpgrade');
        return Promise.resolve(ok(undefined));
      },
      onLoad: () => {
        calls.push('onLoad');
        return Promise.resolve(ok(undefined));
      },
      register: () => {
        calls.push('register');
        return Promise.resolve(ok(emptyRegistration));
      },
      onStart: () => {
        calls.push('onStart');
        return Promise.resolve(ok(undefined));
      },
      onStop: () => {
        calls.push('onStop');
        return Promise.resolve(ok(undefined));
      },
    });

    await host.load(plugin);
    await host.register(plugin.id);
    await host.start(plugin.id);
    await host.stop(plugin.id);

    expect(calls).toEqual(['onUpgrade', 'onLoad', 'register', 'onStart', 'onStop']);
  });

  it('skips onUpgrade on a first install', async () => {
    const calls: string[] = [];
    const { host } = createHost();

    await host.load(
      definition({
        onUpgrade: () => {
          calls.push('onUpgrade');
          return Promise.resolve(ok(undefined));
        },
      }),
    );

    expect(calls).toEqual([]);
  });

  it('skips onUpgrade when the version is unchanged', async () => {
    const calls: string[] = [];
    const previous = new Map([['example', version('1.0.0')]]);
    const { host } = createHost({ previousVersions: previous });

    await host.load(
      definition({
        onUpgrade: () => {
          calls.push('onUpgrade');
          return Promise.resolve(ok(undefined));
        },
      }),
    );

    expect(calls).toEqual([]);
  });

  it('runs onUpgrade before onLoad, so nothing reads a stale schema', async () => {
    const calls: string[] = [];
    const previous = new Map([['example', version('0.9.0')]]);
    const { host } = createHost({ previousVersions: previous });

    await host.load(
      definition({
        onUpgrade: () => {
          calls.push('onUpgrade');
          return Promise.resolve(ok(undefined));
        },
        onLoad: () => {
          calls.push('onLoad');
          return Promise.resolve(ok(undefined));
        },
      }),
    );

    expect(calls).toEqual(['onUpgrade', 'onLoad']);
  });

  it('tracks state through the lifecycle', async () => {
    const { host } = createHost();
    const plugin = definition();

    await host.load(plugin);
    expect(host.get(plugin.id)?.state).toBe('loaded');

    await host.register(plugin.id);
    expect(host.get(plugin.id)?.state).toBe('registered');

    await host.start(plugin.id);
    expect(host.get(plugin.id)?.state).toBe('started');

    await host.stop(plugin.id);
    expect(host.get(plugin.id)?.state).toBe('stopped');
  });

  it('refuses to register a plugin that has not loaded', async () => {
    const { host } = createHost();
    const result = await host.register('never-loaded' as PluginId);
    expect(result.ok).toBe(false);
  });

  it('refuses to start a plugin that has not registered', async () => {
    const { host } = createHost();
    const plugin = definition();
    await host.load(plugin);

    const result = await host.start(plugin.id);
    expect(result.ok).toBe(false);
  });
});

describe('PluginHost validation', () => {
  it('refuses a plugin requiring a newer platform', async () => {
    const { host } = createHost({ platformVersion: '0.5.0' });

    const result = await host.load(definition({ minimumPlatformVersion: version('1.0.0') }));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toMatch(/newer platform/i);
  });

  it('refuses a plugin whose required port is unbound', async () => {
    const { host } = createHost({ boundPorts: new Set<string>() });

    const result = await host.load(definition({ requiredPorts: [STORAGE_PORT] }));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.context).toMatchObject({
      missing: ['data.storage'],
    });
  });

  it('loads when every required port is bound', async () => {
    const { host } = createHost({ boundPorts: new Set(['data.storage']) });
    const result = await host.load(definition({ requiredPorts: [STORAGE_PORT] }));
    expect(result.ok).toBe(true);
  });

  it('loads despite an unbound OPTIONAL port, degrading rather than failing', async () => {
    const optional = createPortToken<unknown>('some.optional', 'Optional capability');
    const { host } = createHost({ boundPorts: new Set<string>() });

    const result = await host.load(definition({ optionalPorts: [optional] }));
    expect(result.ok).toBe(true);
  });

  it('rejects a duplicate plugin id', async () => {
    const { host } = createHost();
    await host.load(definition());

    const second = await host.load(definition());
    expect(second.ok).toBe(false);
  });

  it('rejects an operation exposed over an undeclared transport', async () => {
    const { host } = createHost();
    const plugin = definition({
      transports: ['rest'],
      register: () =>
        Promise.resolve(
          ok({
            ...emptyRegistration,
            operations: [
              {
                id: 'example.thing' as never,
                summary: 'A thing',
                kind: 'query' as const,
                input: { safeParse: () => ({ success: true }) } as never,
                output: { safeParse: () => ({ success: true }) } as never,
                auth: 'required' as const,
                // Declares MCP, but the manifest only permits REST.
                exposure: { mcp: { toolName: 'thing', readOnlyHint: true } },
                handle: () => Promise.resolve(ok(undefined)),
              },
            ],
          }),
        ),
    });

    await host.load(plugin);
    const result = await host.register(plugin.id);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.context).toMatchObject({ transport: 'mcp' });
  });
});

describe('PluginHost failure isolation', () => {
  it('marks a plugin failed when onLoad returns a failure', async () => {
    const { host } = createHost();
    const plugin = definition({
      onLoad: () => Promise.resolve(err(new ConfigurationError('bad config'))),
    });

    const result = await host.load(plugin);

    expect(result.ok).toBe(false);
    expect(host.get(plugin.id)?.state).toBe('failed');
    expect(host.get(plugin.id)?.failure?.message).toBe('bad config');
  });

  it('converts a thrown hook into a Result rather than propagating', async () => {
    // Plugins are third-party code from the host's perspective, so the host
    // never assumes a hook honours its contract.
    const { host } = createHost();
    const plugin = definition({
      onLoad: () => {
        throw new Error('plugin threw during load');
      },
    });

    const result = await host.load(plugin);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toBe('plugin threw during load');
    expect(host.get(plugin.id)?.state).toBe('failed');
  });

  it('lets a healthy plugin start even when another failed', async () => {
    // The property that stops a broken Security Agent taking FinOps down.
    const { host } = createHost();

    const broken = definition({
      id: 'broken' as PluginId,
      onLoad: () => Promise.resolve(err(new ConfigurationError('boom'))),
    });
    const healthyPlugin = definition({ id: 'healthy' as PluginId });

    await host.load(broken);
    await host.load(healthyPlugin);
    await host.register(healthyPlugin.id);
    const started = await host.start(healthyPlugin.id);

    expect(started.ok).toBe(true);
    expect(host.get('broken' as PluginId)?.state).toBe('failed');
    expect(host.get('healthy' as PluginId)?.state).toBe('started');
  });

  it('does not leave a failed register in a registered state', async () => {
    const { host } = createHost();
    const plugin = definition({
      register: (): Promise<Result<PluginRegistration, CloudPilotError>> =>
        Promise.resolve(err(new ConfigurationError('cannot register'))),
    });

    await host.load(plugin);
    const result = await host.register(plugin.id);

    expect(result.ok).toBe(false);
    expect(host.get(plugin.id)?.state).toBe('failed');
  });
});

describe('PluginHost shutdown', () => {
  it('stops an unknown plugin without failing', async () => {
    const { host } = createHost();
    expect((await host.stop('nobody' as PluginId)).ok).toBe(true);
  });

  it('tolerates stopping a plugin that only reached load', async () => {
    // A crash during startup must still release whatever was acquired.
    const { host } = createHost();
    const plugin = definition();
    await host.load(plugin);

    expect((await host.stop(plugin.id)).ok).toBe(true);
    expect(host.get(plugin.id)?.state).toBe('stopped');
  });

  it('does not call onStop twice for an already stopped plugin', async () => {
    let stopCalls = 0;
    const { host } = createHost();
    const plugin = definition({
      onStop: () => {
        stopCalls += 1;
        return Promise.resolve(ok(undefined));
      },
    });

    await host.load(plugin);
    await host.stop(plugin.id);
    await host.stop(plugin.id);

    expect(stopCalls).toBe(1);
  });

  it('stops every plugin in reverse order', async () => {
    const stopped: string[] = [];
    const { host } = createHost();

    for (const id of ['first', 'second', 'third']) {
      await host.load(
        definition({
          id: id as PluginId,
          onStop: () => {
            stopped.push(id);
            return Promise.resolve(ok(undefined));
          },
        }),
      );
    }

    await host.stopAll();
    expect(stopped).toEqual(['third', 'second', 'first']);
  });

  it('keeps stopping others when one refuses to stop', async () => {
    const stopped: string[] = [];
    const { host } = createHost();

    await host.load(
      definition({
        id: 'good' as PluginId,
        onStop: () => {
          stopped.push('good');
          return Promise.resolve(ok(undefined));
        },
      }),
    );
    await host.load(
      definition({
        id: 'bad' as PluginId,
        onStop: () => Promise.resolve(err(new ConfigurationError('will not stop'))),
      }),
    );

    const failures = await host.stopAll();

    expect(failures).toHaveLength(1);
    expect(stopped).toEqual(['good']);
  });
});

describe('PluginHost health', () => {
  const at = '2026-08-05T00:00:00.000Z';

  it('reports healthy for a plugin without a health hook', async () => {
    const { host } = createHost();
    const plugin = definition();
    await host.load(plugin);

    expect((await host.health(plugin.id, at)).status).toBe('healthy');
  });

  it('reports unhealthy for a plugin that is not loaded', async () => {
    const { host } = createHost();
    expect((await host.health('absent' as PluginId, at)).status).toBe('unhealthy');
  });

  it('reports unhealthy for a failed plugin', async () => {
    const { host } = createHost();
    const plugin = definition({
      onLoad: () => Promise.resolve(err(new ConfigurationError('broken'))),
    });
    await host.load(plugin);

    const health = await host.health(plugin.id, at);
    expect(health.status).toBe('unhealthy');
    expect(health.message).toBe('broken');
  });

  it('surfaces a plugin-declared degraded status', async () => {
    const { host } = createHost();
    const plugin = definition({
      health: () =>
        Promise.resolve({
          status: 'degraded' as const,
          checkedAt: at as never,
          checks: [{ name: 'cache', status: 'degraded' as const, message: 'cold' }],
        }),
    });
    await host.load(plugin);

    expect((await host.health(plugin.id, at)).status).toBe('degraded');
  });

  it('does not let a throwing health hook break the health endpoint', async () => {
    const { host } = createHost();
    const plugin = definition({
      health: () => {
        throw new Error('health check exploded');
      },
    });
    await host.load(plugin);

    const health = await host.health(plugin.id, at);
    expect(health.status).toBe('unhealthy');
    expect(health.message).toBe('health check exploded');
  });

  it('aggregates worst-of across plugins', async () => {
    const { host } = createHost();

    await host.load(definition({ id: 'ok' as PluginId }));
    await host.load(
      definition({
        id: 'degraded' as PluginId,
        health: () =>
          Promise.resolve({ status: 'degraded' as const, checkedAt: at as never, checks: [] }),
      }),
    );

    expect(await host.aggregateHealth(at)).toBe('degraded');
  });

  it('reports healthy overall when nothing is loaded', async () => {
    const { host } = createHost();
    expect(await host.aggregateHealth(at)).toBe('healthy');
  });
});
