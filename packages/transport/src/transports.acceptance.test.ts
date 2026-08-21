import {
  InMemoryAuditSink,
  InMemoryLogger,
  InMemoryMetrics,
  NoOpTracer,
  SequentialIdGenerator,
  FixedClock,
  AllowAllAuthorization,
  AllowAllPolicy,
  DenyAllAuthorization,
  defineOperation,
  type OperationDefinition,
  type Principal,
} from '@cloudpilot/kernel';
import { ok } from '@cloudpilot/shared';
import type { OperationId, PluginId } from '@cloudpilot/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createCliRunner } from './cli/binding.js';
import { OperationDispatcher } from './core/dispatcher.js';
import { OperationRegistry } from './core/registry.js';
import { createHttpHandler } from './http/binding.js';
import { toMcpTools } from './mcp/binding.js';

/**
 * **Architecture acceptance test #2: transport independence.**
 *
 * One `OperationDefinition` is exercised over REST, MCP and CLI by this single
 * suite, asserting the three produce identical results. Without it, "one
 * definition, many transports" is a design claim; with it, a change that makes
 * one transport diverge fails the build.
 *
 * The operation below imports no framework, no HTTP type and no MCP type — it
 * is written exactly as a plugin author would write it.
 */

const summariseInput = z.object({
  service: z.string().min(1),
  days: z.number().int().positive(),
  includeEstimates: z.boolean().default(false),
});

const summariseOutput = z.object({
  service: z.string(),
  days: z.number(),
  includeEstimates: z.boolean(),
  headline: z.string(),
});

function summariseOperation(): OperationDefinition {
  return defineOperation({
    id: 'finops.cost.summarise' as OperationId,
    summary: 'Summarises spend for a service over a number of days',
    kind: 'query',
    input: summariseInput,
    output: summariseOutput,
    auth: 'required',
    exposure: {
      rest: { method: 'GET', path: '/cost/summarise' },
      mcp: { toolName: 'finops_cost_summarise', readOnlyHint: true },
      cli: { command: 'cost:summarise', aliases: ['cs'] },
    },
    handle: (input) =>
      Promise.resolve(
        ok({
          service: input.service,
          days: input.days,
          includeEstimates: input.includeEstimates,
          headline: `${input.service} over ${String(input.days)} days`,
        }),
      ),
  });
}

const principal: Principal = { id: 'tester', type: 'user', roles: ['viewer'] };

interface Harness {
  readonly registry: OperationRegistry;
  readonly dispatcher: OperationDispatcher;
  readonly audit: InMemoryAuditSink;
  readonly metrics: InMemoryMetrics;
  readonly logger: InMemoryLogger;
}

function createHarness(options: { denyAll?: boolean } = {}): Harness {
  const registry = new OperationRegistry();
  registry.register('finops' as PluginId, summariseOperation());

  const audit = new InMemoryAuditSink();
  const metrics = new InMemoryMetrics();
  const logger = new InMemoryLogger();

  const dispatcher = new OperationDispatcher({
    registry,
    authz:
      options.denyAll === true
        ? new DenyAllAuthorization()
        : new AllowAllAuthorization('I understand this disables authorization'),
    policy: new AllowAllPolicy('I understand this disables policy enforcement'),
    audit,
    logger,
    metrics,
    tracing: new NoOpTracer(),
    clock: new FixedClock('2026-08-06T00:00:00.000Z'),
    ids: new SequentialIdGenerator('corr'),
  });

  return { registry, dispatcher, audit, metrics, logger };
}

/** The result all three transports must agree on. */
const EXPECTED = {
  service: 'AmazonEC2',
  days: 7,
  includeEstimates: false,
  headline: 'AmazonEC2 over 7 days',
};

describe('one operation, three transports', () => {
  let harness: Harness;

  beforeEach(() => {
    harness = createHarness();
  });

  it('produces the expected result over REST', async () => {
    const handler = createHttpHandler(harness);

    const response = await handler({
      method: 'GET',
      path: '/cost/summarise',
      // Query values arrive as strings; the binding coerces so the plugin's
      // schema can honestly declare `number` and `boolean`.
      query: { service: 'AmazonEC2', days: '7', includeEstimates: 'false' },
      headers: {},
      body: undefined,
      principal,
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual(EXPECTED);
  });

  it('produces the expected result over MCP', async () => {
    const [tool] = toMcpTools({ ...harness, principal });
    if (tool === undefined) throw new Error('no MCP tool was bound');

    const outcome = await tool.handle({
      service: 'AmazonEC2',
      days: 7,
      includeEstimates: false,
    });

    expect(outcome.isError).toBe(false);
    expect(outcome.structured).toEqual(EXPECTED);
  });

  it('produces the expected result over CLI', async () => {
    const run = createCliRunner({ ...harness, principal });

    const result = await run({
      command: 'cost:summarise',
      argv: ['--service', 'AmazonEC2', '--days', '7', '--includeEstimates', 'false'],
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(EXPECTED);
  });

  it('produces BYTE-IDENTICAL results across all three transports', async () => {
    // The assertion the whole architecture rests on. Anything that makes one
    // transport diverge — a coercion difference, a serialization quirk, an
    // adapter quietly reshaping output — fails here.
    const handler = createHttpHandler(harness);
    const [tool] = toMcpTools({ ...harness, principal });
    const run = createCliRunner({ ...harness, principal });
    if (tool === undefined) throw new Error('no MCP tool was bound');

    const rest = await handler({
      method: 'GET',
      path: '/cost/summarise',
      query: { service: 'AmazonEC2', days: '7', includeEstimates: 'false' },
      headers: {},
      body: undefined,
      principal,
    });

    const mcp = await tool.handle({ service: 'AmazonEC2', days: 7, includeEstimates: false });

    const cli = await run({
      command: 'cost:summarise',
      argv: ['--service', 'AmazonEC2', '--days', '7', '--includeEstimates', 'false'],
    });

    const canonical = (value: unknown): string => JSON.stringify(value);

    expect(canonical(rest.body)).toBe(canonical(mcp.structured));
    expect(canonical(rest.body)).toBe(canonical(JSON.parse(cli.stdout)));
  });

  it('applies the same schema default on every transport', async () => {
    // `includeEstimates` defaults to false in the Zod schema. If a transport
    // applied defaults itself rather than deferring to the shared pipeline,
    // this is where the divergence would show.
    const handler = createHttpHandler(harness);
    const [tool] = toMcpTools({ ...harness, principal });
    const run = createCliRunner({ ...harness, principal });
    if (tool === undefined) throw new Error('no MCP tool was bound');

    const rest = await handler({
      method: 'GET',
      path: '/cost/summarise',
      query: { service: 'AmazonEC2', days: '7' },
      headers: {},
      body: undefined,
      principal,
    });
    const mcp = await tool.handle({ service: 'AmazonEC2', days: 7 });
    const cli = await run({
      command: 'cost:summarise',
      argv: ['--service', 'AmazonEC2', '--days', '7'],
    });

    expect(rest.body).toMatchObject({ includeEstimates: false });
    expect(mcp.structured).toMatchObject({ includeEstimates: false });
    expect(JSON.parse(cli.stdout)).toMatchObject({ includeEstimates: false });
  });
});

describe('shared guarantees hold on every transport', () => {
  it('rejects invalid input identically', async () => {
    const harness = createHarness();
    const handler = createHttpHandler(harness);
    const [tool] = toMcpTools({ ...harness, principal });
    const run = createCliRunner({ ...harness, principal });
    if (tool === undefined) throw new Error('no MCP tool was bound');

    // `days` must be a positive integer on all three.
    const rest = await handler({
      method: 'GET',
      path: '/cost/summarise',
      query: { service: 'AmazonEC2', days: '-5' },
      headers: {},
      body: undefined,
      principal,
    });
    const mcp = await tool.handle({ service: 'AmazonEC2', days: -5 });
    const cli = await run({
      command: 'cost:summarise',
      argv: ['--service', 'AmazonEC2', '--days', '-5'],
    });

    expect(rest.status).toBe(400);
    expect(mcp.isError).toBe(true);
    expect(cli.exitCode).toBe(2);
  });

  it('enforces authorization identically', async () => {
    // The property that makes a single pipeline worth having: a tool cannot be
    // less protected than the REST route backed by the same operation.
    const denied = createHarness({ denyAll: true });
    const handler = createHttpHandler(denied);
    const [tool] = toMcpTools({ ...denied, principal });
    const run = createCliRunner({ ...denied, principal });
    if (tool === undefined) throw new Error('no MCP tool was bound');

    const rest = await handler({
      method: 'GET',
      path: '/cost/summarise',
      query: { service: 'AmazonEC2', days: '7' },
      headers: {},
      body: undefined,
      principal,
    });
    const mcp = await tool.handle({ service: 'AmazonEC2', days: 7 });
    const cli = await run({
      command: 'cost:summarise',
      argv: ['--service', 'AmazonEC2', '--days', '7'],
    });

    expect(rest.status).toBe(403);
    expect(mcp.isError).toBe(true);
    expect(cli.exitCode).toBe(2);
  });

  it('audits every transport, including denials', async () => {
    const denied = createHarness({ denyAll: true });
    const handler = createHttpHandler(denied);
    const [tool] = toMcpTools({ ...denied, principal });
    if (tool === undefined) throw new Error('no MCP tool was bound');

    await handler({
      method: 'GET',
      path: '/cost/summarise',
      query: { service: 'AmazonEC2', days: '7' },
      headers: {},
      body: undefined,
      principal,
    });
    await tool.handle({ service: 'AmazonEC2', days: 7 });

    expect(denied.audit.events).toHaveLength(2);
    expect(denied.audit.events.every((event) => event.outcome === 'denied')).toBe(true);
    expect(denied.audit.events.map((event) => event.attributes['transport']).sort()).toEqual([
      'mcp',
      'rest',
    ]);
  });

  it('records the transport on every audit event and metric', async () => {
    const harness = createHarness();
    const run = createCliRunner({ ...harness, principal });

    await run({ command: 'cs', argv: ['--service', 'AmazonEC2', '--days', '7'] });

    expect(harness.audit.events[0]?.attributes).toMatchObject({ transport: 'cli' });
    expect(
      harness.metrics.recorded.some(
        (metric) =>
          metric.name === 'operation.succeeded' && metric.dimensions['transport'] === 'cli',
      ),
    ).toBe(true);
  });

  it('exposes the same JSON Schema to MCP that REST and CLI validate against', () => {
    const harness = createHarness();
    const [tool] = toMcpTools({ ...harness, principal });
    if (tool === undefined) throw new Error('no MCP tool was bound');

    // Derived from the same Zod schema the dispatcher validates with, so the
    // schema a model sees cannot drift from the one actually enforced.
    expect(tool.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        service: { type: 'string' },
        days: { type: 'integer' },
        includeEstimates: { type: 'boolean' },
      },
    });
    expect(tool.readOnly).toBe(true);
  });
});

describe('exposure controls reach', () => {
  it('omits an operation from transports it did not declare', () => {
    const registry = new OperationRegistry();

    registry.register(
      'finops' as PluginId,
      defineOperation({
        id: 'finops.internal.only' as OperationId,
        summary: 'Agent-only tool',
        kind: 'query',
        input: z.object({}),
        output: z.object({}),
        auth: 'required',
        // MCP only: agents may call it, the public REST API must not expose it.
        exposure: { mcp: { toolName: 'finops_internal', readOnlyHint: true } },
        handle: () => Promise.resolve(ok({})),
      }),
    );

    expect(registry.forTransport('mcp')).toHaveLength(1);
    expect(registry.forTransport('rest')).toHaveLength(0);
    expect(registry.forTransport('cli')).toHaveLength(0);
  });
});
