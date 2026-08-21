import {
  AllowAllAuthorization,
  AllowAllPolicy,
  DenyAllAuthorization,
  DenyAllPolicy,
  FixedClock,
  InMemoryAuditSink,
  InMemoryLogger,
  InMemoryCache,
  InMemoryMetrics,
  NoOpTracer,
  SequentialIdGenerator,
  defineOperation,
  type AuditPort,
  type CachePort,
  type OperationDefinition,
  type Principal,
} from '@cloudpilot/kernel';
import { InfrastructureError, ValidationError, err, ok } from '@cloudpilot/shared';
import type { OperationId, PluginId } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { OperationDispatcher, type DispatcherDependencies } from './dispatcher.js';
import { OperationRegistry } from './registry.js';

const principal: Principal = { id: 'tester', type: 'user', roles: ['viewer'] };

/**
 * Builds a test operation.
 *
 * Overrides are merged onto the built definition rather than spread into
 * `defineOperation`, because a `Partial<OperationDefinition>` in the argument
 * position erases the generic parameters and collapses `handle`'s input to
 * `unknown` — losing exactly the inference `defineOperation` exists to preserve.
 */
function operation(overrides: Partial<OperationDefinition> = {}): OperationDefinition {
  const base = defineOperation({
    id: 'test.echo' as OperationId,
    summary: 'Echoes a message',
    kind: 'query',
    input: z.object({ message: z.string().min(1) }),
    output: z.object({ echoed: z.string() }),
    auth: 'required',
    exposure: { rest: { method: 'GET', path: '/echo' } },
    handle: (input) => Promise.resolve(ok({ echoed: input.message })),
  });

  return { ...base, ...overrides };
}

interface Setup {
  readonly dispatcher: OperationDispatcher;
  readonly audit: InMemoryAuditSink;
  readonly metrics: InMemoryMetrics;
  readonly logger: InMemoryLogger;
}

function setup(
  options: {
    operation?: OperationDefinition;
    denyAuthz?: boolean;
    denyPolicy?: boolean;
    audit?: AuditPort;
    cache?: CachePort;
  } = {},
): Setup {
  const registry = new OperationRegistry();
  registry.register('test' as PluginId, options.operation ?? operation());

  const audit = new InMemoryAuditSink();
  const metrics = new InMemoryMetrics();
  const logger = new InMemoryLogger();

  const deps: DispatcherDependencies = {
    registry,
    authz:
      options.denyAuthz === true
        ? new DenyAllAuthorization()
        : new AllowAllAuthorization('I understand this disables authorization'),
    policy:
      options.denyPolicy === true
        ? new DenyAllPolicy()
        : new AllowAllPolicy('I understand this disables policy enforcement'),
    audit: options.audit ?? audit,
    logger,
    metrics,
    tracing: new NoOpTracer(),
    clock: new FixedClock('2026-08-06T00:00:00.000Z'),
    ids: new SequentialIdGenerator('corr'),
    ...(options.cache === undefined ? {} : { cache: options.cache }),
  };

  return { dispatcher: new OperationDispatcher(deps), audit, metrics, logger };
}

function request(overrides: Record<string, unknown> = {}): never {
  return {
    operationId: 'test.echo' as OperationId,
    input: { message: 'hello' },
    principal,
    transport: 'rest' as const,
    ...overrides,
  } as never;
}

describe('pipeline ordering', () => {
  it('rejects invalid input before reaching the handler', async () => {
    let handlerRan = false;
    const { dispatcher } = setup({
      operation: operation({
        handle: () => {
          handlerRan = true;
          return Promise.resolve(ok({ echoed: 'x' }));
        },
      }),
    });

    const result = await dispatcher.dispatch(request({ input: { message: '' } }));

    expect(result.ok).toBe(false);
    expect(handlerRan).toBe(false);
  });

  it('rejects an unauthenticated caller before authorization', async () => {
    const { dispatcher } = setup();
    const result = await dispatcher.dispatch(request({ principal: undefined }));

    expect(!result.ok && result.error.code).toBe('UNAUTHENTICATED');
  });

  it('allows a public operation with no principal', async () => {
    const { dispatcher } = setup({ operation: operation({ auth: 'public' }) });
    const result = await dispatcher.dispatch(request({ principal: undefined }));

    expect(result.ok).toBe(true);
  });

  it('denies when authorization refuses', async () => {
    const { dispatcher } = setup({ denyAuthz: true });
    const result = await dispatcher.dispatch(request());

    expect(!result.ok && result.error.code).toBe('UNAUTHORIZED');
  });

  it('skips authorization for a public operation', async () => {
    // A public operation must remain reachable even under a deny-all binding,
    // otherwise "public" would mean nothing.
    const { dispatcher } = setup({
      operation: operation({ auth: 'public' }),
      denyAuthz: true,
    });

    expect((await dispatcher.dispatch(request())).ok).toBe(true);
  });

  it('evaluates policy only when an operation declares a requirement', async () => {
    const withoutPolicy = setup({ denyPolicy: true });
    expect((await withoutPolicy.dispatcher.dispatch(request())).ok).toBe(true);

    const withPolicy = setup({
      operation: operation({ policy: { action: 'test.echo.invoke' } }),
      denyPolicy: true,
    });
    const denied = await withPolicy.dispatcher.dispatch(request());

    expect(!denied.ok && denied.error.code).toBe('POLICY_DENIED');
  });

  it('validates output and refuses to return a malformed response', async () => {
    // A handler returning the wrong shape would otherwise reach a client as
    // broken JSON or a blank chart.
    const { dispatcher, logger } = setup({
      operation: operation({
        handle: () => Promise.resolve(ok({ wrong: 'shape' })),
      }),
    });

    const result = await dispatcher.dispatch(request());

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('VALIDATION');
    expect(logger.logs.some((log) => log.level === 'error')).toBe(true);
  });

  it('records a successful call, not only a failing one', async () => {
    // Silence would otherwise be ambiguous: no line could mean the call worked
    // or that it never arrived. The correlation id ties the line to its trace.
    const { dispatcher, logger } = setup({});

    const result = await dispatcher.dispatch(request());
    if (!result.ok) throw new Error('dispatch failed');

    const completed = logger.logs.find((log) => log.message === 'Operation completed');

    expect(completed?.level).toBe('info');
    expect(completed?.fields).toMatchObject({
      operation: 'test.echo',
      transport: 'rest',
      correlationId: result.value.correlationId,
    });
    expect(typeof completed?.fields?.['durationMs']).toBe('number');
  });

  it('applies schema defaults from the operation, not the transport', async () => {
    const { dispatcher } = setup({
      operation: defineOperation({
        id: 'test.echo' as OperationId,
        summary: 'Echoes a message',
        kind: 'query',
        input: z.object({ message: z.string(), loud: z.boolean().default(false) }),
        output: z.object({ echoed: z.string(), loud: z.boolean() }),
        auth: 'required',
        exposure: { rest: { method: 'GET', path: '/echo' } },
        handle: (input) => Promise.resolve(ok({ echoed: input.message, loud: input.loud })),
      }),
    });

    const result = await dispatcher.dispatch(request());
    expect(result.ok && result.value.output).toMatchObject({ loud: false });
  });
});

describe('handler isolation', () => {
  it('converts a thrown handler into a failure rather than an unhandled rejection', async () => {
    const { dispatcher } = setup({
      operation: operation({
        handle: () => {
          throw new Error('plugin exploded');
        },
      }),
    });

    const result = await dispatcher.dispatch(request());

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toBe('plugin exploded');
  });

  it('propagates a handler failure unchanged', async () => {
    const { dispatcher } = setup({
      operation: operation({
        handle: () => Promise.resolve(err(new ValidationError('bad period'))),
      }),
    });

    const result = await dispatcher.dispatch(request());
    expect(!result.ok && result.error.message).toBe('bad period');
  });

  it('fails cleanly for an unknown operation', async () => {
    const { dispatcher } = setup();
    const result = await dispatcher.dispatch(request({ operationId: 'nope.missing' }));

    expect(!result.ok && result.error.code).toBe('NOT_FOUND');
  });
});

describe('audit', () => {
  it('records a successful call', async () => {
    const { dispatcher, audit } = setup();
    await dispatcher.dispatch(request());

    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]).toMatchObject({ action: 'test.echo', outcome: 'success' });
  });

  it('records a denial as denied, not as a generic failure', async () => {
    // A denial is precisely the event a compliance reviewer looks for.
    const { dispatcher, audit } = setup({ denyAuthz: true });
    await dispatcher.dispatch(request());

    expect(audit.events[0]?.outcome).toBe('denied');
  });

  it('records a handler failure as failure', async () => {
    const { dispatcher, audit } = setup({
      operation: operation({
        handle: () => Promise.resolve(err(new InfrastructureError('upstream down'))),
      }),
    });

    await dispatcher.dispatch(request());
    expect(audit.events[0]?.outcome).toBe('failure');
  });

  it('does not fail the request when the audit sink is unavailable', async () => {
    // An unavailable sink must not become an outage, but the gap has to be
    // visible in the logs.
    const brokenAudit: AuditPort = {
      record: () => Promise.resolve(err(new InfrastructureError('sink unreachable'))),
    };
    const { dispatcher, logger } = setup({ audit: brokenAudit });

    const result = await dispatcher.dispatch(request());

    expect(result.ok).toBe(true);
    expect(logger.logs.some((log) => log.message.includes('Failed to record audit'))).toBe(true);
  });
});

describe('correlation', () => {
  it('generates a correlation id when the caller supplies none', async () => {
    const { dispatcher } = setup();
    const result = await dispatcher.dispatch(request());

    expect(result.ok && result.value.correlationId).toBe('corr-00000001');
  });

  it('preserves a caller-supplied correlation id end to end', async () => {
    const { dispatcher, audit } = setup();
    const result = await dispatcher.dispatch(request({ correlationId: 'inbound-123' }));

    expect(result.ok && result.value.correlationId).toBe('inbound-123');
    expect(audit.events[0]?.correlationId).toBe('inbound-123');
  });
});

describe('metrics', () => {
  it('counts successes and failures separately, dimensioned by transport', async () => {
    const { dispatcher, metrics } = setup();
    await dispatcher.dispatch(request());

    expect(
      metrics.recorded.some(
        (metric) =>
          metric.name === 'operation.succeeded' && metric.dimensions['transport'] === 'rest',
      ),
    ).toBe(true);
  });

  it('records duration', async () => {
    const { dispatcher, metrics } = setup();
    await dispatcher.dispatch(request());

    expect(metrics.recorded.some((metric) => metric.name === 'operation.duration')).toBe(true);
  });

  it('counts an unknown operation', async () => {
    const { dispatcher, metrics } = setup();
    await dispatcher.dispatch(request({ operationId: 'nope.missing' }));

    expect(metrics.counterTotal('operation.unknown')).toBe(1);
  });
});

describe('caching cannot become an authorization bypass', () => {
  const cacheable = (): OperationDefinition => operation({ cache: { ttlSeconds: 60 } });

  const tenant = {
    tenantId: 'acme' as never,
    displayName: 'Acme',
    accounts: [
      { provider: 'aws' as never, accountId: '111122223333', displayName: 'prod', regions: [] },
    ],
    defaultAccountId: '111122223333',
  };

  it('serves a repeated query from cache, running the handler once', async () => {
    let calls = 0;
    const cache = new InMemoryCache();
    const { dispatcher } = setup({
      cache,
      operation: operation({
        cache: { ttlSeconds: 60 },
        handle: () => {
          calls += 1;
          return Promise.resolve(ok({ echoed: 'hello' }));
        },
      }),
    });

    await dispatcher.dispatch(request({ tenant }));
    const second = await dispatcher.dispatch(request({ tenant }));

    expect(second.ok).toBe(true);
    expect(calls).toBe(1);
  });

  it('denies an unauthorized caller even when the value is already cached', async () => {
    // The property the whole placement exists for. If the cache sat in front of
    // dispatch, this second caller would receive the first caller's data without
    // any decision being made about them.
    const cache = new InMemoryCache();

    const allowed = setup({ cache, operation: cacheable() });
    const warmed = await allowed.dispatcher.dispatch(request({ tenant }));
    expect(warmed.ok).toBe(true);

    const denied = setup({ cache, operation: cacheable(), denyAuthz: true });
    const result = await denied.dispatcher.dispatch(request({ tenant }));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('UNAUTHORIZED');
  });

  it('denies on policy even when the value is already cached', async () => {
    const cache = new InMemoryCache();

    const allowed = setup({ cache, operation: cacheable() });
    await allowed.dispatcher.dispatch(request({ tenant }));

    const denied = setup({
      cache,
      operation: operation({
        cache: { ttlSeconds: 60 },
        policy: { action: 'test.read', resourceType: 'thing' },
      }),
      denyPolicy: true,
    });

    const result = await denied.dispatcher.dispatch(request({ tenant }));
    expect(!result.ok && result.error.code).toBe('POLICY_DENIED');
  });

  it('rejects unauthenticated callers before the cache is consulted', async () => {
    const cache = new InMemoryCache();
    const { dispatcher } = setup({ cache, operation: cacheable() });

    await dispatcher.dispatch(request({ tenant }));
    const result = await dispatcher.dispatch(request({ tenant, principal: undefined }));

    expect(!result.ok && result.error.code).toBe('UNAUTHENTICATED');
  });

  it('keeps tenants apart, even for identical input', async () => {
    let calls = 0;
    const cache = new InMemoryCache();
    const { dispatcher } = setup({
      cache,
      operation: operation({
        cache: { ttlSeconds: 60 },
        handle: () => {
          calls += 1;
          return Promise.resolve(ok({ echoed: 'hello' }));
        },
      }),
    });

    await dispatcher.dispatch(request({ tenant }));
    await dispatcher.dispatch(request({ tenant: { ...tenant, tenantId: 'other' as never } }));

    // Two tenants, two entries. A shared entry would be a cross-tenant leak.
    expect(calls).toBe(2);
  });

  it('treats reordered input keys as one entry', async () => {
    let calls = 0;
    const cache = new InMemoryCache();
    const { dispatcher } = setup({
      cache,
      operation: operation({
        cache: { ttlSeconds: 60 },
        input: z.object({ message: z.string(), verbose: z.boolean().default(false) }),
        handle: () => {
          calls += 1;
          return Promise.resolve(ok({ echoed: 'hello' }));
        },
      }),
    });

    await dispatcher.dispatch(request({ tenant, input: { message: 'hi', verbose: true } }));
    await dispatcher.dispatch(request({ tenant, input: { verbose: true, message: 'hi' } }));

    expect(calls).toBe(1);
  });

  it('never caches a command, whatever it declares', async () => {
    let calls = 0;
    const cache = new InMemoryCache();
    const { dispatcher } = setup({
      cache,
      operation: operation({
        kind: 'command',
        cache: { ttlSeconds: 60 },
        handle: () => {
          calls += 1;
          return Promise.resolve(ok({ echoed: 'hello' }));
        },
      }),
    });

    await dispatcher.dispatch(request({ tenant }));
    await dispatcher.dispatch(request({ tenant }));

    expect(calls).toBe(2);
  });

  it('does not cache a failure, so a blip cannot become an outage', async () => {
    let calls = 0;
    const cache = new InMemoryCache();
    const { dispatcher } = setup({
      cache,
      operation: operation({
        cache: { ttlSeconds: 60 },
        handle: () => {
          calls += 1;
          return calls === 1
            ? Promise.resolve(err(new InfrastructureError('upstream blip')))
            : Promise.resolve(ok({ echoed: 'recovered' }));
        },
      }),
    });

    const first = await dispatcher.dispatch(request({ tenant }));
    const second = await dispatcher.dispatch(request({ tenant }));

    expect(first.ok).toBe(false);
    expect(second.ok).toBe(true);
    expect(calls).toBe(2);
  });

  it('runs the handler when no cache is bound at all', async () => {
    const { dispatcher } = setup({ operation: cacheable() });
    expect((await dispatcher.dispatch(request({ tenant }))).ok).toBe(true);
  });

  it('passes the tenant to the handler without interpreting it', async () => {
    let seen: unknown;
    const { dispatcher } = setup({
      operation: operation({
        handle: (_input, context) => {
          seen = (context as { tenant?: unknown }).tenant;
          return Promise.resolve(ok({ echoed: 'hello' }));
        },
      }),
    });

    await dispatcher.dispatch(request({ tenant }));
    expect(seen).toMatchObject({ tenantId: 'acme', defaultAccountId: '111122223333' });
  });
});

describe('the audit record carries the estate, not only the identity', () => {
  const tenant = {
    tenantId: 'acme' as never,
    displayName: 'Acme',
    accounts: [
      { provider: 'aws' as never, accountId: '111122223333', displayName: 'prod', regions: [] },
    ],
    defaultAccountId: '111122223333',
  };

  it('records the resolved tenant and account', async () => {
    // `principal.tenantId` is a claim; this is what was actually resolved, and
    // it is what answers "who did what, to whose data".
    const { dispatcher, audit } = setup();
    await dispatcher.dispatch(request({ tenant }));

    expect(audit.events[0]?.attributes).toMatchObject({
      transport: 'rest',
      tenantId: 'acme',
      accountId: '111122223333',
    });
  });

  it('omits tenant fields entirely when no tenant was resolved', async () => {
    // A CLI run or an MCP tool call may legitimately have none; an empty string
    // would be a worse record than an absent field.
    const { dispatcher, audit } = setup();
    await dispatcher.dispatch(request());

    expect(Object.keys(audit.events[0]?.attributes ?? {})).not.toContain('tenantId');
  });

  it('records a denial with its reason code, since a denial is the interesting event', async () => {
    const { dispatcher, audit } = setup({ denyAuthz: true });
    await dispatcher.dispatch(request({ tenant }));

    expect(audit.events[0]).toMatchObject({ outcome: 'denied' });
    expect(audit.events[0]?.attributes).toMatchObject({ errorCode: 'UNAUTHORIZED' });
  });
});
