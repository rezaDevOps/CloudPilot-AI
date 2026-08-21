import { SemVer } from '@cloudpilot/shared';
import type { PluginId } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import { FakeLLM, textResponse } from '../adapters/memory/ai.js';
import { InMemoryStorage } from '../adapters/memory/data.js';
import { InMemoryLogger, InMemoryMetrics } from '../adapters/memory/observability.js';
import { FixedClock, SequentialIdGenerator } from '../adapters/memory/platform.js';
import { AllowAllAuthorization, AllowAllPolicy } from '../adapters/memory/security.js';
import { CACHE_PORT, STORAGE_PORT } from '../ports/data.js';
import { createPortToken } from '../ports/token.js';
import { createPluginContext, type PluginContextBindings } from './context-builder.js';

function version(): SemVer {
  const parsed = SemVer.parse('0.1.0');
  if (!parsed.ok) throw new Error('bad fixture');
  return parsed.value;
}

function bindings(overrides: Partial<PluginContextBindings> = {}): PluginContextBindings {
  return {
    pluginId: 'finops' as PluginId,
    platformVersion: version(),
    logger: new InMemoryLogger(),
    metrics: new InMemoryMetrics(),
    clock: new FixedClock('2026-08-08T00:00:00.000Z'),
    ids: new SequentialIdGenerator(),
    ...overrides,
  };
}

describe('identity and namespacing', () => {
  it('carries the plugin id and platform version', () => {
    const context = createPluginContext(bindings());

    expect(context.pluginId).toBe('finops');
    expect(context.platformVersion.toString()).toBe('0.1.0');
  });

  it('namespaces the context to the plugin', () => {
    // The runtime counterpart to the compile-time rule that plugins may not
    // import each other: one plugin cannot address another's stored state.
    expect(createPluginContext(bindings()).namespace).toBe('finops');
  });
});

describe('defaults', () => {
  it('supplies a complete context from the five required bindings', () => {
    // A host wires what it has; a plugin still sees every port.
    const context = createPluginContext(bindings());

    expect(context.data.storage).toBeDefined();
    expect(context.data.cache).toBeDefined();
    expect(context.messaging.events).toBeDefined();
    expect(context.scheduling.scheduler).toBeDefined();
    expect(context.ai.vectors).toBeDefined();
    expect(context.tools).toBeDefined();
  });

  it('prefers a supplied binding over the default', () => {
    const storage = new InMemoryStorage();
    const context = createPluginContext(bindings({ storage }));

    expect(context.data.storage).toBe(storage);
  });

  it('uses the supplied LLM when one is bound', async () => {
    const llm = new FakeLLM([textResponse('hello')]);
    const context = createPluginContext(bindings({ llm }));

    const result = await context.ai.llm.complete({
      model: 'reasoning' as never,
      messages: [{ role: 'user', content: [{ kind: 'text', text: 'x' }] }],
    });

    expect(result.ok && result.value.content[0]).toEqual({ kind: 'text', text: 'hello' });
  });
});

describe('security defaults', () => {
  it('denies authorization when nothing is bound', async () => {
    // An unbound security port must never read as permission granted.
    const context = createPluginContext(bindings());

    const decision = await context.security.authz.can(
      { id: 'u', type: 'user', roles: [] },
      'anything',
      { type: 'thing', id: 'x' },
    );

    expect(decision.ok && decision.value.effect).toBe('deny');
  });

  it('denies policy when nothing is bound', async () => {
    const context = createPluginContext(bindings());

    const decision = await context.security.policy.evaluate({
      principal: { id: 'u', type: 'user', roles: [] },
      action: 'anything',
      context: {},
    });

    expect(decision.ok && decision.value.effect).toBe('deny');
  });

  it('requires a host to state explicitly that it is permissive', async () => {
    const context = createPluginContext(
      bindings({
        authz: new AllowAllAuthorization('I understand this disables authorization'),
        policy: new AllowAllPolicy('I understand this disables policy enforcement'),
      }),
    );

    const decision = await context.security.authz.can(
      { id: 'u', type: 'user', roles: [] },
      'anything',
      { type: 'thing', id: 'x' },
    );

    expect(decision.ok && decision.value.effect).toBe('allow');
  });
});

describe('unbound LLM', () => {
  it('fails on use rather than at wiring time', async () => {
    // A plugin that never summarises anything should still load in a host with
    // no model configured.
    const context = createPluginContext(bindings());

    const result = await context.ai.llm.complete({
      model: 'reasoning' as never,
      messages: [{ role: 'user', content: [{ kind: 'text', text: 'x' }] }],
    });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('CONFIGURATION');
  });

  it('yields an empty stream rather than hanging', async () => {
    const context = createPluginContext(bindings());
    const chunks = [];

    for await (const chunk of context.ai.llm.stream({
      model: 'reasoning' as never,
      messages: [],
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([]);
  });
});

describe('configuration', () => {
  it('returns the fallback for an absent key', () => {
    const context = createPluginContext(bindings());
    expect(context.config.get('missing', 7)).toBe(7);
  });

  it('returns a configured value', () => {
    const context = createPluginContext(bindings({ config: { defaultDays: 30 } }));
    expect(context.config.get('defaultDays', 7)).toBe(30);
  });

  it('reports key presence', () => {
    const context = createPluginContext(bindings({ config: { a: 1 } }));

    expect(context.config.has('a')).toBe(true);
    expect(context.config.has('b')).toBe(false);
  });
});

describe('host-bound ports', () => {
  const CUSTOM = createPortToken<{ value: string }>('custom.port', 'A plugin-declared port');

  it('resolves a bound port', () => {
    const context = createPluginContext(
      bindings({ extra: new Map([['custom.port', { value: 'bound' }]]) }),
    );

    const resolved = context.resolve(CUSTOM);
    expect(resolved.ok && resolved.value.value).toBe('bound');
  });

  it('fails clearly for an unbound port', () => {
    // A wiring mistake surfaces as a handled error at load time rather than a
    // TypeError on a request path.
    const context = createPluginContext(bindings());

    const resolved = context.resolve(CUSTOM);
    expect(resolved.ok).toBe(false);
    expect(!resolved.ok && resolved.error.context).toMatchObject({ port: 'custom.port' });
  });

  it('returns undefined for an unbound optional port', () => {
    expect(createPluginContext(bindings()).optional(CACHE_PORT)).toBeUndefined();
  });

  it('returns a bound optional port', () => {
    const storage = new InMemoryStorage();
    const context = createPluginContext(
      bindings({ extra: new Map([[STORAGE_PORT.key, storage]]) }),
    );

    expect(context.optional(STORAGE_PORT)).toBe(storage);
  });
});
