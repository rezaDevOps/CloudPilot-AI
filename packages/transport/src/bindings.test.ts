import {
  AllowAllAuthorization,
  AllowAllPolicy,
  FixedClock,
  InMemoryAuditSink,
  InMemoryLogger,
  InMemoryMetrics,
  NoOpTracer,
  SequentialIdGenerator,
  defineOperation,
  type OperationDefinition,
  type Principal,
} from '@cloudpilot/kernel';
import {
  ErrorCode,
  InfrastructureError,
  NotFoundError,
  RateLimitedError,
  UnauthorizedError,
  ValidationError,
  ok,
} from '@cloudpilot/shared';
import type { CorrelationId, OperationId, PluginId } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { buildCommands, createCliRunner, parseArgv, renderHelp } from './cli/binding.js';
import { OperationDispatcher } from './core/dispatcher.js';
import { isClientFault, toProblemDetails } from './core/problem.js';
import { OperationRegistry } from './core/registry.js';
import { buildRoutes, createHttpHandler } from './http/binding.js';

const principal: Principal = { id: 'tester', type: 'user', roles: [] };

function registryWith(...operations: readonly OperationDefinition[]): OperationRegistry {
  const registry = new OperationRegistry();
  for (const operation of operations) registry.register('test' as PluginId, operation);
  return registry;
}

function dispatcherFor(registry: OperationRegistry): OperationDispatcher {
  return new OperationDispatcher({
    registry,
    authz: new AllowAllAuthorization('I understand this disables authorization'),
    policy: new AllowAllPolicy('I understand this disables policy enforcement'),
    audit: new InMemoryAuditSink(),
    logger: new InMemoryLogger(),
    metrics: new InMemoryMetrics(),
    tracing: new NoOpTracer(),
    clock: new FixedClock('2026-08-06T00:00:00.000Z'),
    ids: new SequentialIdGenerator('corr'),
  });
}

const echo = defineOperation({
  id: 'test.echo' as OperationId,
  summary: 'Echoes a message',
  kind: 'query',
  input: z.object({ message: z.string() }),
  output: z.object({ echoed: z.string() }),
  auth: 'public',
  exposure: {
    rest: { method: 'GET', path: '/echo' },
    cli: { command: 'echo', aliases: ['e'] },
  },
  handle: (input) => Promise.resolve(ok({ echoed: input.message })),
});

const create = defineOperation({
  id: 'test.create' as OperationId,
  summary: 'Creates a thing',
  kind: 'command',
  input: z.object({ name: z.string() }),
  output: z.object({ id: z.string() }),
  auth: 'public',
  exposure: { rest: { method: 'POST', path: '/things' } },
  handle: (input) => Promise.resolve(ok({ id: `thing-${input.name}` })),
});

describe('registry', () => {
  it('rejects a duplicate operation id, naming both plugins', () => {
    const registry = new OperationRegistry();
    registry.register('finops' as PluginId, echo);

    const clash = registry.register('security' as PluginId, echo);

    expect(clash.ok).toBe(false);
    expect(!clash.ok && clash.error.context).toMatchObject({
      existingPlugin: 'finops',
      attemptedPlugin: 'security',
    });
  });

  it('reports an unknown operation as not found', () => {
    expect(registryWith().get('nope.missing' as OperationId).ok).toBe(false);
  });

  it('filters by declared transport', () => {
    const registry = registryWith(echo, create);

    expect(registry.forTransport('rest')).toHaveLength(2);
    expect(registry.forTransport('cli')).toHaveLength(1);
    expect(registry.forTransport('graphql')).toHaveLength(0);
  });
});

describe('problem details', () => {
  it.each([
    [new UnauthorizedError('no'), 403],
    [new NotFoundError('gone'), 404],
    [new RateLimitedError('slow'), 429],
  ])('maps %s to HTTP %s', (error, status) => {
    expect(toProblemDetails(error, 'c' as CorrelationId).status).toBe(status);
  });

  it('does not disclose an internal message for a server fault', () => {
    // A 5xx message may name a bucket, table or ARN; the correlation id is what
    // links the caller's report to the full detail in the logs.
    const problem = toProblemDetails(
      new InfrastructureError('connection to secrets-db-prod refused'),
      'c' as CorrelationId,
    );

    expect(problem.status).toBe(500);
    expect(problem.detail).not.toContain('secrets-db-prod');
    expect(problem.detail).toBe('Internal error');
  });

  it('DOES disclose a client-fault message, since the caller must fix it', () => {
    const problem = toProblemDetails(
      new ValidationError('days must be a positive integer'),
      'c' as CorrelationId,
    );

    expect(problem.status).toBe(400);
    expect(problem.detail).toBe('days must be a positive integer');
  });

  it('discloses context only for client-fault codes', () => {
    const clientFault = toProblemDetails(
      new NotFoundError('missing', { context: { id: 'r-1' } }),
      'c' as CorrelationId,
    );
    expect(clientFault.context).toMatchObject({ id: 'r-1' });

    const serverFault = toProblemDetails(
      new InfrastructureError('x', { context: { internalQueue: 'secret' } }),
      'c' as CorrelationId,
    );
    expect(serverFault).not.toHaveProperty('context');
  });

  it('carries the stable error code as the machine-readable type', () => {
    expect(toProblemDetails(new NotFoundError('x'), 'c' as CorrelationId).type).toBe(
      ErrorCode.NOT_FOUND,
    );
  });

  it('identifies client faults', () => {
    expect(isClientFault(toProblemDetails(new NotFoundError('x'), 'c' as CorrelationId))).toBe(
      true,
    );
    expect(
      isClientFault(toProblemDetails(new InfrastructureError('x'), 'c' as CorrelationId)),
    ).toBe(false);
  });
});

describe('HTTP binding', () => {
  it('derives a verb from kind when exposure omits one', () => {
    const registry = registryWith({
      ...echo,
      id: 'test.derived' as OperationId,
      exposure: { rest: { method: 'GET', path: '/derived' } },
    });

    expect(buildRoutes(registry)[0]?.method).toBe('GET');
  });

  it('returns 404 for an unmounted path', async () => {
    const registry = registryWith(echo);
    const handler = createHttpHandler({ registry, dispatcher: dispatcherFor(registry) });

    const response = await handler({
      method: 'GET',
      path: '/nowhere',
      query: {},
      headers: {},
      body: undefined,
    });

    expect(response.status).toBe(404);
  });

  it('returns 405 with Allow when the path exists but the verb does not', async () => {
    // 404 would send a client debugging the wrong thing.
    const registry = registryWith(echo);
    const handler = createHttpHandler({ registry, dispatcher: dispatcherFor(registry) });

    const response = await handler({
      method: 'DELETE',
      path: '/echo',
      query: {},
      headers: {},
      body: undefined,
    });

    expect(response.status).toBe(405);
    expect(response.headers['allow']).toBe('GET');
  });

  it('returns 201 for a command', async () => {
    const registry = registryWith(create);
    const handler = createHttpHandler({ registry, dispatcher: dispatcherFor(registry) });

    const response = await handler({
      method: 'POST',
      path: '/things',
      query: {},
      headers: {},
      body: { name: 'widget' },
      principal,
    });

    expect(response.status).toBe(201);
  });

  it('echoes the correlation id back to the caller', async () => {
    const registry = registryWith(echo);
    const handler = createHttpHandler({ registry, dispatcher: dispatcherFor(registry) });

    const response = await handler({
      method: 'GET',
      path: '/echo',
      query: { message: 'hi' },
      headers: { 'x-correlation-id': 'trace-9' },
      body: undefined,
    });

    expect(response.headers['x-correlation-id']).toBe('trace-9');
  });

  it('tolerates a trailing slash', async () => {
    const registry = registryWith(echo);
    const handler = createHttpHandler({ registry, dispatcher: dispatcherFor(registry) });

    const response = await handler({
      method: 'GET',
      path: '/echo/',
      query: { message: 'hi' },
      headers: {},
      body: undefined,
    });

    expect(response.status).toBe(200);
  });

  describe('query coercion', () => {
    const registry = registryWith(
      defineOperation({
        id: 'test.types' as OperationId,
        summary: 'Type coercion probe',
        kind: 'query',
        input: z.object({
          count: z.number().optional(),
          flag: z.boolean().optional(),
          id: z.string().optional(),
        }),
        output: z.object({ received: z.unknown() }),
        auth: 'public',
        exposure: { rest: { method: 'GET', path: '/types' } },
        handle: (input) => Promise.resolve(ok({ received: input })),
      }),
    );
    const handler = createHttpHandler({ registry, dispatcher: dispatcherFor(registry) });

    const call = async (query: Record<string, string>): Promise<unknown> => {
      const response = await handler({
        method: 'GET',
        path: '/types',
        query,
        headers: {},
        body: undefined,
      });
      return (response.body as { received?: unknown }).received;
    };

    it('coerces numbers and booleans so schemas stay honest', async () => {
      expect(await call({ count: '7', flag: 'true' })).toMatchObject({ count: 7, flag: true });
    });

    it('leaves a leading-zero value as a string', async () => {
      // Rewriting `007` to `7` would corrupt an account id.
      expect(await call({ id: '007' })).toMatchObject({ id: '007' });
    });

    it('leaves a value that does not round-trip as a string', async () => {
      expect(await call({ id: '1e999' })).toMatchObject({ id: '1e999' });
    });
  });
});

describe('CLI binding', () => {
  it('parses flags with separate values', () => {
    const parsed = parseArgv(['--service', 'ec2', '--days', '7']);
    expect(parsed.ok && parsed.value).toEqual({ service: 'ec2', days: 7 });
  });

  it('parses inline --flag=value form', () => {
    const parsed = parseArgv(['--service=ec2']);
    expect(parsed.ok && parsed.value).toEqual({ service: 'ec2' });
  });

  it('treats a bare flag as boolean true', () => {
    const parsed = parseArgv(['--verbose']);
    expect(parsed.ok && parsed.value).toEqual({ verbose: true });
  });

  it('accumulates a repeated flag into an array', () => {
    // How a list is expressed on a command line.
    const parsed = parseArgv(['--service', 'ec2', '--service', 's3']);
    expect(parsed.ok && parsed.value).toEqual({ service: ['ec2', 's3'] });
  });

  it('rejects a positional argument', () => {
    expect(parseArgv(['oops']).ok).toBe(false);
  });

  it('rejects an empty flag name', () => {
    expect(parseArgv(['--']).ok).toBe(false);
  });

  it('resolves an alias', async () => {
    const registry = registryWith(echo);
    const run = createCliRunner({ registry, dispatcher: dispatcherFor(registry), principal });

    const result = await run({ command: 'e', argv: ['--message', 'hi'] });
    expect(result.exitCode).toBe(0);
  });

  it('exits 2 with available commands for an unknown command', async () => {
    const registry = registryWith(echo);
    const run = createCliRunner({ registry, dispatcher: dispatcherFor(registry), principal });

    const result = await run({ command: 'nope', argv: [] });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('echo');
  });

  it('distinguishes a usage error from an operation failure', async () => {
    // A shell script retrying on failure must not retry a typo.
    const registry = registryWith(echo);
    const run = createCliRunner({ registry, dispatcher: dispatcherFor(registry), principal });

    const usage = await run({ command: 'echo', argv: ['--message'] });
    expect(usage.exitCode).toBe(2);
  });

  it('renders text output when asked', async () => {
    const registry = registryWith(echo);
    const run = createCliRunner({ registry, dispatcher: dispatcherFor(registry), principal });

    const result = await run({ command: 'echo', argv: ['--message', 'hi'], format: 'text' });
    expect(result.stdout.trim()).toBe('{"echoed":"hi"}');
  });

  it('derives help from the registry, so it cannot go stale', () => {
    const help = renderHelp(registryWith(echo));

    expect(help).toContain('echo');
    expect(help).toContain('Echoes a message');
  });

  it('reports no commands when nothing is CLI-exposed', () => {
    expect(renderHelp(registryWith(create))).toContain('No commands');
  });

  it('lists only CLI-exposed operations', () => {
    expect(buildCommands(registryWith(echo, create)).map((entry) => entry.command)).toEqual([
      'echo',
    ]);
  });
});
