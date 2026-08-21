import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { defineOperation } from '../plugin/operation.js';
import { EMBEDDING_PORT, LLM_PORT, MEMORY_PORT, VECTOR_STORE_PORT } from './ai.js';
import { CACHE_PORT, STORAGE_PORT } from './data.js';
import { defineSubscription, EVENT_BUS_PORT, NOTIFICATION_PORT } from './messaging.js';
import { LOGGER_PORT, METRICS_PORT, TRACING_PORT } from './observability.js';
import { CLOCK_PORT, FEATURE_FLAG_PORT, ID_GENERATOR_PORT } from './platform.js';
import { SCHEDULER_PORT } from './scheduling.js';
import { AUDIT_PORT, AUTHORIZATION_PORT, POLICY_PORT, SECRETS_PORT } from './security.js';
import { createPortToken, type PortToken } from './token.js';

/**
 * Port token keys are part of the platform's public contract: they appear in
 * plugin manifests, error messages and diagnostics. A duplicate or renamed key
 * silently breaks every plugin that declares it, so the registry is asserted
 * rather than assumed.
 */
const ALL_TOKENS: readonly PortToken<unknown>[] = [
  LLM_PORT,
  EMBEDDING_PORT,
  VECTOR_STORE_PORT,
  MEMORY_PORT,
  STORAGE_PORT,
  CACHE_PORT,
  EVENT_BUS_PORT,
  NOTIFICATION_PORT,
  SCHEDULER_PORT,
  SECRETS_PORT,
  AUTHORIZATION_PORT,
  POLICY_PORT,
  AUDIT_PORT,
  LOGGER_PORT,
  METRICS_PORT,
  TRACING_PORT,
  CLOCK_PORT,
  FEATURE_FLAG_PORT,
  ID_GENERATOR_PORT,
];

describe('port token registry', () => {
  it('declares all nineteen ports', () => {
    expect(ALL_TOKENS).toHaveLength(19);
  });

  it('has no duplicate keys', () => {
    const keys = ALL_TOKENS.map((token) => token.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('namespaces every key by concern group', () => {
    for (const token of ALL_TOKENS) {
      expect(token.key).toMatch(
        /^(ai|data|messaging|scheduling|security|observability|platform)\./,
      );
    }
  });

  it('documents every port, since the description surfaces in diagnostics', () => {
    for (const token of ALL_TOKENS) {
      expect(token.description.length).toBeGreaterThan(10);
    }
  });

  it('pins the exact key of each port, so a rename is a deliberate breaking change', () => {
    expect(ALL_TOKENS.map((t) => t.key).sort()).toEqual([
      'ai.embeddings',
      'ai.llm',
      'ai.memory',
      'ai.vectors',
      'data.cache',
      'data.storage',
      'messaging.events',
      'messaging.notifications',
      'observability.logger',
      'observability.metrics',
      'observability.tracing',
      'platform.clock',
      'platform.featureFlags',
      'platform.ids',
      'scheduling.scheduler',
      'security.audit',
      'security.authorization',
      'security.policy',
      'security.secrets',
    ]);
  });
});

describe('createPortToken', () => {
  it('produces a token carrying its key and description', () => {
    const token = createPortToken<string>('custom.port', 'A plugin-declared port');

    expect(token.key).toBe('custom.port');
    expect(token.description).toBe('A plugin-declared port');
  });

  it('carries no runtime type field, so the phantom cannot be observed', () => {
    const token = createPortToken<string>('custom.port', 'desc');
    expect(Object.keys(token).sort()).toEqual(['description', 'key']);
  });
});

describe('definition helpers', () => {
  it('defineOperation preserves the definition unchanged at runtime', () => {
    const operation = defineOperation({
      id: 'test.op' as never,
      summary: 'Test operation',
      kind: 'query',
      input: z.object({ a: z.string() }),
      output: z.object({ b: z.number() }),
      auth: 'required',
      exposure: { rest: { method: 'GET', path: '/op' } },
      handle: (input) => Promise.resolve({ ok: true, value: { b: input.a.length } }),
    });

    expect(operation.id).toBe('test.op');
    expect(operation.kind).toBe('query');
  });

  it('defineSubscription preserves the subscription unchanged at runtime', () => {
    const subscription = defineSubscription({
      eventName: 'test.happened',
      version: 1,
      schema: z.object({ total: z.number() }),
      handle: () => Promise.resolve({ ok: true, value: undefined }),
    });

    expect(subscription.eventName).toBe('test.happened');
    expect(subscription.version).toBe(1);
  });
});
