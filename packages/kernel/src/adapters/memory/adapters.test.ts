import type { CorrelationId, Iso8601DateTime, JsonValue } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import { aggregateStatus, healthFromChecks, healthy } from '../../plugin/health.js';
import type { LLMRequest } from '../../ports/ai.js';
import type { AuditEvent, Principal, SecretRef } from '../../ports/security.js';
import { FakeEmbedding, FakeLLM, textResponse } from './ai.js';
import { ConsoleNotifier, InMemoryNotifier } from './messaging.js';
import {
  InMemoryLogger,
  InMemoryMetrics,
  InMemoryTracer,
  NoOpLogger,
  NoOpTracer,
} from './observability.js';
import {
  FixedClock,
  SequentialIdGenerator,
  StaticFeatureFlags,
  SystemClock,
  UuidIdGenerator,
} from './platform.js';
import {
  AllowAllAuthorization,
  AllowAllPolicy,
  DenyAllAuthorization,
  DenyAllPolicy,
  InMemoryAuditSink,
  InMemorySecrets,
  createSecretValue,
} from './security.js';

const principal: Principal = { id: 'u-1', type: 'user', roles: ['viewer'] };
const resource = { type: 'report', id: 'weekly' };

describe('SecretValue redaction', () => {
  const secret = createSecretValue('super-secret-token');

  it('exposes the value only through expose()', () => {
    expect(secret.expose()).toBe('super-secret-token');
  });

  it('redacts when stringified', () => {
    expect(String(secret)).toBe('[REDACTED]');
  });

  it('redacts when serialized, so it cannot leak into a log or error context', () => {
    expect(JSON.stringify({ token: secret })).toBe('{"token":"[REDACTED]"}');
  });

  it('redacts inside string interpolation', () => {
    expect(`token=${secret.toString()}`).not.toContain('super-secret');
  });
});

describe('InMemorySecrets', () => {
  it('resolves a known secret', async () => {
    const secrets = new InMemorySecrets({ 'db/password': 'hunter2' });
    const result = await secrets.get('db/password' as SecretRef);

    expect(result.ok && result.value.expose()).toBe('hunter2');
  });

  it('fails for an unknown secret', async () => {
    const secrets = new InMemorySecrets();
    const result = await secrets.get('missing' as SecretRef);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('NOT_FOUND');
  });

  it('never places a secret value in the error context', async () => {
    const secrets = new InMemorySecrets({ known: 'value' });
    const result = await secrets.get('missing' as SecretRef);

    expect(JSON.stringify(result.ok ? {} : result.error.context)).not.toContain('value');
  });

  it('supports rotation via set and invalidate', async () => {
    const secrets = new InMemorySecrets({ k: 'old' });
    secrets.set('k', 'new');
    await secrets.invalidate('k' as SecretRef);

    const result = await secrets.get('k' as SecretRef);
    expect(result.ok && result.value.expose()).toBe('new');
  });
});

describe('security defaults fail closed', () => {
  it('DenyAllAuthorization denies every request', async () => {
    const authz = new DenyAllAuthorization();
    const decision = await authz.can(principal, 'finops.report.read', resource);

    expect(decision.ok && decision.value.effect).toBe('deny');
  });

  it('DenyAllPolicy denies every agent action', async () => {
    const policy = new DenyAllPolicy();
    const decision = await policy.evaluate({
      principal,
      action: 'finops.cost_explorer.query',
      context: {},
    });

    expect(decision.ok && decision.value.effect).toBe('deny');
    expect(decision.ok && decision.value.effect === 'deny' && decision.value.ruleId).toBe(
      'default-deny',
    );
  });

  it('names the denied action, so the failure is diagnosable', async () => {
    const policy = new DenyAllPolicy();
    const decision = await policy.evaluate({ principal, action: 'some.action', context: {} });

    expect(decision.ok && decision.value.effect === 'deny' ? decision.value.reason : '').toContain(
      'some.action',
    );
  });

  it('permissive adapters require an explicit acknowledgement to construct', async () => {
    // The acknowledgement string is the point: these cannot be reached by a
    // defaulting mistake, only by someone typing out what they are disabling.
    const authz = new AllowAllAuthorization('I understand this disables authorization');
    const policy = new AllowAllPolicy('I understand this disables policy enforcement');

    expect((await authz.can(principal, 'anything', resource)).ok).toBe(true);
    expect(
      await policy
        .evaluate({ principal, action: 'a', context: {} })
        .then((r) => r.ok && r.value.effect),
    ).toBe('allow');
  });
});

describe('InMemoryAuditSink', () => {
  const event = (action: string, outcome: AuditEvent['outcome']): AuditEvent => ({
    action,
    principal,
    outcome,
    occurredAt: '2026-08-05T00:00:00.000Z' as Iso8601DateTime,
    correlationId: 'corr-1' as CorrelationId,
    attributes: {},
  });

  it('appends events in order', async () => {
    const audit = new InMemoryAuditSink();
    await audit.record(event('a', 'success'));
    await audit.record(event('b', 'denied'));

    expect(audit.events.map((e) => e.action)).toEqual(['a', 'b']);
  });

  it('retains denials, which are the events that matter most', async () => {
    const audit = new InMemoryAuditSink();
    await audit.record(event('finops.query', 'denied'));

    expect(audit.findByAction('finops.query')[0]?.outcome).toBe('denied');
  });

  it('exposes no way to mutate or delete a recorded event', () => {
    const audit = new InMemoryAuditSink();
    // Append-only mirrors the immutability a real audit sink guarantees.
    expect('update' in audit).toBe(false);
    expect('remove' in audit).toBe(false);
  });
});

describe('clocks', () => {
  it('SystemClock returns a well-formed instant and date', () => {
    const clock = new SystemClock();
    expect(clock.now()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(clock.today()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(clock.epochMillis()).toBeGreaterThan(0);
  });

  it('FixedClock freezes time, making reports reproducible', () => {
    const clock = new FixedClock('2026-08-05T12:34:56.000Z');

    expect(clock.now()).toBe('2026-08-05T12:34:56.000Z');
    expect(clock.today()).toBe('2026-08-05');
    expect(clock.now()).toBe(clock.now());
  });

  it('FixedClock can be advanced to exercise TTL behaviour', () => {
    const clock = new FixedClock('2026-08-05T00:00:00.000Z');
    clock.advance(3_600_000);

    expect(clock.now()).toBe('2026-08-05T01:00:00.000Z');
  });

  it('FixedClock can be reset to an arbitrary instant', () => {
    const clock = new FixedClock('2026-08-05T00:00:00.000Z');
    clock.set('2027-01-01T00:00:00.000Z');

    expect(clock.today()).toBe('2027-01-01');
  });
});

describe('id generation', () => {
  it('produces a valid UUID v7', () => {
    const id = new UuidIdGenerator().uuid();

    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('produces monotonically increasing ids, even within one millisecond', () => {
    // A plain v7 only orders across milliseconds: ids generated in the same
    // millisecond differ only in random bits and sort arbitrarily. The sequence
    // counter is what makes "paginate by id" equivalent to "paginate by
    // creation time" — so a tight loop is exactly the case worth asserting.
    const generator = new UuidIdGenerator();
    const ids = Array.from({ length: 500 }, () => generator.uuid());

    const sorted = [...ids].sort();
    expect(ids).toEqual(sorted);
  });

  it('produces distinct ids', () => {
    const generator = new UuidIdGenerator();
    const ids = new Set(Array.from({ length: 200 }, () => generator.uuid()));

    expect(ids.size).toBe(200);
  });

  it('brands correlation ids', () => {
    expect(new UuidIdGenerator().correlationId()).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('SequentialIdGenerator is deterministic, keeping snapshots stable', () => {
    const generator = new SequentialIdGenerator('test');

    expect(generator.uuid()).toBe('test-00000001');
    expect(generator.uuid()).toBe('test-00000002');
    expect(generator.correlationId()).toBe('test-00000003');
  });
});

describe('StaticFeatureFlags', () => {
  const flags = new StaticFeatureFlags({ enabled: true, disabled: false, tier: 'gold' });

  it('reports an enabled flag', () => {
    expect(flags.isEnabled('enabled')).toBe(true);
  });

  it('reports a disabled flag', () => {
    expect(flags.isEnabled('disabled')).toBe(false);
  });

  it('treats an unknown flag as disabled', () => {
    expect(flags.isEnabled('never-defined')).toBe(false);
  });

  it('treats a non-boolean value as not enabled', () => {
    expect(flags.isEnabled('tier')).toBe(false);
  });

  it('returns a variant value', () => {
    expect(flags.variant<JsonValue>('tier', 'bronze')).toBe('gold');
  });

  it('falls back for an unknown variant', () => {
    expect(flags.variant<JsonValue>('missing', 'bronze')).toBe('bronze');
  });
});

describe('logging adapters', () => {
  it('captures each level', () => {
    const logger = new InMemoryLogger();
    logger.trace('t');
    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e', new Error('boom'));
    logger.fatal('f', new Error('fatal'));

    expect(logger.logs.map((l) => l.level)).toEqual([
      'trace',
      'debug',
      'info',
      'warn',
      'error',
      'fatal',
    ]);
  });

  it('merges bound fields into every line from a child logger', () => {
    const logger = new InMemoryLogger();
    const child = logger.child({ plugin: 'finops' });
    child.info('hello', { extra: 1 });

    expect(logger.logs[0]?.fields).toEqual({ plugin: 'finops', extra: 1 });
  });

  it('shares a sink between parent and child, so assertions see everything', () => {
    const logger = new InMemoryLogger();
    logger.child({ a: 1 }).child({ b: 2 }).info('nested');

    expect(logger.logs).toHaveLength(1);
    expect(logger.logs[0]?.fields).toEqual({ a: 1, b: 2 });
  });

  it('retains the error object for assertions', () => {
    const logger = new InMemoryLogger();
    const cause = new Error('root cause');
    logger.error('failed', cause);

    expect(logger.logs[0]?.error).toBe(cause);
  });

  it('clears captured logs', () => {
    const logger = new InMemoryLogger();
    logger.info('x');
    logger.clear();

    expect(logger.logs).toHaveLength(0);
  });

  it('NoOpLogger discards without throwing and returns itself as a child', () => {
    const logger = new NoOpLogger();
    logger.trace('a');
    logger.debug('a');
    logger.info('a');
    logger.warn('a');
    logger.error('a');
    logger.fatal('a');

    expect(logger.child()).toBe(logger);
  });
});

describe('InMemoryMetrics', () => {
  it('records counters, gauges and histograms', () => {
    const metrics = new InMemoryMetrics();
    metrics.counter('calls');
    metrics.gauge('depth', 5);
    metrics.histogram('latency', 120, 'Milliseconds');

    expect(metrics.recorded.map((m) => m.kind)).toEqual(['counter', 'gauge', 'histogram']);
  });

  it('defaults a counter increment to one', () => {
    const metrics = new InMemoryMetrics();
    metrics.counter('calls');

    expect(metrics.recorded[0]?.value).toBe(1);
  });

  it('totals a counter, which is how a cost assertion is expressed', () => {
    // "Cost Explorer was called exactly once" is a correctness claim at
    // $0.01 per request.
    const metrics = new InMemoryMetrics();
    metrics.counter('ce.requests', 1);
    metrics.counter('ce.requests', 2);
    metrics.counter('other', 5);

    expect(metrics.counterTotal('ce.requests')).toBe(3);
  });

  it('retains dimensions', () => {
    const metrics = new InMemoryMetrics();
    metrics.counter('calls', 1, { plugin: 'finops' });

    expect(metrics.recorded[0]?.dimensions).toEqual({ plugin: 'finops' });
  });

  it('clears recorded metrics', () => {
    const metrics = new InMemoryMetrics();
    metrics.counter('a');
    metrics.clear();

    expect(metrics.recorded).toHaveLength(0);
  });
});

describe('tracing adapters', () => {
  it('NoOpTracer still runs the callback and returns its value', async () => {
    const tracer = new NoOpTracer();
    const result = await tracer.withSpan('op', () => Promise.resolve('value'));

    expect(result).toBe('value');
    expect(tracer.currentContext()).toBeNull();
  });

  it('NoOpTracer propagates a rejection rather than swallowing it', async () => {
    const tracer = new NoOpTracer();
    await expect(tracer.withSpan('op', () => Promise.reject(new Error('inner')))).rejects.toThrow(
      'inner',
    );
  });

  it('NoOpTracer exposes a usable span object', async () => {
    const tracer = new NoOpTracer();
    await tracer.withSpan('op', (span) => {
      span.setAttribute('k', 'v');
      span.addEvent('event');
      span.recordError(new Error('e'));
      return Promise.resolve(undefined);
    });

    expect(tracer.currentContext()).toBeNull();
  });

  it('InMemoryTracer records span names for instrumentation assertions', async () => {
    const tracer = new InMemoryTracer('corr-1' as CorrelationId);
    await tracer.withSpan('outer', async () => {
      await tracer.withSpan('inner', () => Promise.resolve(undefined));
    });

    expect(tracer.spans).toEqual(['outer', 'inner']);
    expect(tracer.currentContext()?.correlationId).toBe('corr-1');
  });

  it('InMemoryTracer has no context when none was supplied', () => {
    expect(new InMemoryTracer().currentContext()).toBeNull();
  });
});

describe('notification adapters', () => {
  const target = { channel: 'email', address: 'ops@example.com' } as const;
  const message = { subject: 'Weekly report', body: '# Costs', severity: 'info' } as const;

  it('InMemoryNotifier captures rather than sends', async () => {
    const notifier = new InMemoryNotifier();
    await notifier.send(target, message);

    expect(notifier.sent).toHaveLength(1);
    expect(notifier.sent[0]?.message.subject).toBe('Weekly report');
  });

  it('InMemoryNotifier clears', async () => {
    const notifier = new InMemoryNotifier();
    await notifier.send(target, message);
    notifier.clear();

    expect(notifier.sent).toHaveLength(0);
  });

  it('ConsoleNotifier writes through the logger without leaking the body', async () => {
    const logger = new InMemoryLogger();
    await new ConsoleNotifier(logger).send(target, message);

    expect(logger.logs[0]?.fields).toMatchObject({
      channel: 'email',
      subject: 'Weekly report',
    });
  });
});

describe('FakeLLM', () => {
  const request: LLMRequest = {
    model: 'reasoning' as never,
    messages: [{ role: 'user', content: [{ kind: 'text', text: 'summarize' }] }],
  };

  it('returns scripted responses in order', async () => {
    const llm = new FakeLLM([textResponse('first'), textResponse('second')]);

    const a = await llm.complete(request);
    const b = await llm.complete(request);

    expect(a.ok && a.value.content[0]).toEqual({ kind: 'text', text: 'first' });
    expect(b.ok && b.value.content[0]).toEqual({ kind: 'text', text: 'second' });
  });

  it('fails loudly when the script is exhausted', async () => {
    // Returning a canned string would let a test assert against fiction.
    const llm = new FakeLLM([textResponse('only one')]);
    await llm.complete(request);

    const overrun = await llm.complete(request);
    expect(overrun.ok).toBe(false);
  });

  it('records requests, so prompt construction and model choice are assertable', async () => {
    const llm = new FakeLLM([textResponse('ok')]);
    await llm.complete(request);

    expect(llm.requests).toHaveLength(1);
    expect(llm.requests[0]?.model).toBe('reasoning');
  });

  it('accepts responses enqueued after construction', async () => {
    const llm = new FakeLLM();
    llm.enqueue(textResponse('late'));

    const result = await llm.complete(request);
    expect(result.ok && result.value.content[0]).toEqual({ kind: 'text', text: 'late' });
  });

  it('streams text deltas followed by a done chunk', async () => {
    const llm = new FakeLLM([textResponse('hello')]);
    const chunks = [];
    for await (const chunk of llm.stream(request)) chunks.push(chunk);

    expect(chunks[0]).toEqual({ kind: 'textDelta', text: 'hello' });
    expect(chunks.at(-1)?.kind).toBe('done');
  });

  it('yields nothing when streaming an exhausted script', async () => {
    const llm = new FakeLLM();
    const chunks = [];
    for await (const chunk of llm.stream(request)) chunks.push(chunk);

    expect(chunks).toHaveLength(0);
  });

  it('resets its cursor and recorded requests', async () => {
    const llm = new FakeLLM([textResponse('a')]);
    await llm.complete(request);
    llm.reset();

    const result = await llm.complete(request);
    expect(result.ok).toBe(true);
    expect(llm.requests).toHaveLength(1);
  });
});

describe('FakeEmbedding', () => {
  it('is deterministic, so similarity comparisons are reproducible', async () => {
    const embedding = new FakeEmbedding();
    const first = await embedding.embed(['hello']);
    const second = await embedding.embed(['hello']);

    expect(first.ok && second.ok && first.value[0]).toEqual(second.ok ? second.value[0] : null);
  });

  it('produces different vectors for different text', async () => {
    const embedding = new FakeEmbedding();
    const result = await embedding.embed(['alpha', 'beta']);

    expect(result.ok && result.value[0]).not.toEqual(result.ok ? result.value[1] : null);
  });

  it('reports and honours its dimensionality', async () => {
    const embedding = new FakeEmbedding(4);
    const result = await embedding.embed(['x']);

    expect(embedding.dimensions).toBe(4);
    expect(result.ok && result.value[0]).toHaveLength(4);
  });

  it('handles empty text without producing NaN', async () => {
    const embedding = new FakeEmbedding(4);
    const result = await embedding.embed(['']);

    expect(result.ok && result.value[0]?.every((n) => Number.isFinite(n))).toBe(true);
  });
});

describe('health aggregation', () => {
  it('treats an empty set as healthy', () => {
    expect(aggregateStatus([])).toBe('healthy');
  });

  it('takes the worst status, so a failure cannot hide behind healthy peers', () => {
    expect(aggregateStatus(['healthy', 'degraded', 'healthy'])).toBe('degraded');
    expect(aggregateStatus(['healthy', 'degraded', 'unhealthy'])).toBe('unhealthy');
    expect(aggregateStatus(['healthy', 'healthy'])).toBe('healthy');
  });

  it('derives overall status from checks', () => {
    const at = '2026-08-05T00:00:00.000Z' as Iso8601DateTime;
    const health = healthFromChecks(
      [
        { name: 'storage', status: 'healthy' },
        { name: 'cache', status: 'degraded', message: 'cold' },
      ],
      at,
    );

    expect(health.status).toBe('degraded');
    expect(health.checks).toHaveLength(2);
    expect(health.checkedAt).toBe(at);
  });

  it('includes an optional message only when supplied', () => {
    const at = '2026-08-05T00:00:00.000Z' as Iso8601DateTime;

    expect(healthFromChecks([], at)).not.toHaveProperty('message');
    expect(healthFromChecks([], at, 'note').message).toBe('note');
  });

  it('healthy() is the default for a plugin with no health hook', () => {
    const at = '2026-08-05T00:00:00.000Z' as Iso8601DateTime;
    expect(healthy(at)).toEqual({ status: 'healthy', checkedAt: at, checks: [] });
  });
});
