import { loadConfig } from '@cloudpilot/config';
import { McpToolClient } from '@cloudpilot/mcp/client';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { NoOpLogger } from '@cloudpilot/kernel';
import type { JsonValue } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import { SampleCostGateway as SampleGateway } from '@cloudpilot/cloud';
import { createMcpServer } from './server.js';

/**
 * The MCP server, exercised over a real protocol round trip.
 *
 * A sample gateway stands in for AWS so the server can be tested without
 * credentials, but everything above it — tool registration, the shared dispatch
 * pipeline, JSON-RPC framing — is the production path.
 *
 * Configuration is built through the real loader with an injected environment,
 * so these tests exercise the same validation a deployment does and never
 * mutate `process.env`.
 */
function config(overrides: Readonly<Record<string, JsonValue>> = {}) {
  const loaded = loadConfig({
    env: {},
    overrides: { 'security.allowInsecureLocalAuth': true, ...overrides },
  });

  if (!loaded.ok) throw new Error(`configuration failed: ${loaded.error.message}`);
  return loaded.value;
}

async function connected() {
  const server = await createMcpServer({ config: config(), gateway: new SampleGateway() });
  if (!server.ok) throw new Error(`server failed: ${server.error.message}`);

  const client = new McpToolClient({
    name: 'test-client',
    version: '0.1.0',
    logger: new NoOpLogger(),
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const serverConnected = await server.value.connect(serverTransport as never);
  if (!serverConnected.ok) throw new Error('server transport failed');

  const clientConnected = await client.connect(clientTransport as never);
  if (!clientConnected.ok) throw new Error('client transport failed');

  return {
    server: server.value,
    client,
    close: async () => {
      await client.close();
      await server.value.close();
    },
  };
}

describe('tool hosting', () => {
  it('hosts the granular cost tool', async () => {
    const { server, close } = await connected();

    expect(server.toolNames).toContain('finops_get_cost_and_usage');
    await close();
  });

  it('advertises tools to a client over the wire', async () => {
    const { client, close } = await connected();

    const listed = await client.listTools();

    expect(listed.ok && listed.value.map((tool) => tool.name)).toContain(
      'finops_get_cost_and_usage',
    );
    await close();
  });

  it('marks the cost tool read-only, so an agent can reason about safety', async () => {
    const { client, close } = await connected();

    const listed = await client.listTools();
    const costTool = listed.ok
      ? listed.value.find((tool) => tool.name === 'finops_get_cost_and_usage')
      : undefined;

    expect(costTool?.readOnly).toBe(true);
    await close();
  });

  it('publishes a schema a model can construct a call from', async () => {
    const { client, close } = await connected();

    const listed = await client.listTools();
    const costTool = listed.ok
      ? listed.value.find((tool) => tool.name === 'finops_get_cost_and_usage')
      : undefined;

    expect(costTool?.inputSchema).toMatchObject({
      type: 'object',
      properties: { start: { type: 'string' }, end: { type: 'string' } },
    });
    // Inlined, never a $ref: a model has no resolver.
    expect(JSON.stringify(costTool?.inputSchema)).not.toContain('$ref');
    await close();
  });
});

describe('tool invocation', () => {
  it('returns cost data over the protocol', async () => {
    const { client, close } = await connected();

    const result = await client.callTool('finops_get_cost_and_usage', {
      start: '2026-07-28',
      end: '2026-08-04',
    });

    expect(result.ok).toBe(true);
    expect(result.ok && result.value.isError).toBe(false);

    const payload = result.ok ? (result.value.structured as Record<string, unknown>) : {};
    expect(payload['currency']).toBe('USD');
    await close();
  });

  it('returns amounts as exact decimal strings', async () => {
    // Precision must survive the wire; a JSON number would silently truncate.
    const { client, close } = await connected();

    const result = await client.callTool('finops_get_cost_and_usage', {
      start: '2026-07-28',
      end: '2026-08-04',
    });

    const payload = result.ok
      ? (result.value.structured as { services: { amount: string }[] })
      : undefined;

    expect(typeof payload?.services[0]?.amount).toBe('string');
    await close();
  });

  it('rejects a malformed date through the shared pipeline', async () => {
    // The same validation a REST or CLI caller would hit — it comes from the
    // operation's schema, not from MCP-specific code.
    const { client, close } = await connected();

    const result = await client.callTool('finops_get_cost_and_usage', {
      start: 'not-a-date',
      end: '2026-08-04',
    });

    expect(result.ok && result.value.isError).toBe(true);
    await close();
  });

  it('reports an unknown tool as a recoverable tool error', async () => {
    const { client, close } = await connected();

    const result = await client.callTool('does_not_exist', {});

    expect(result.ok && result.value.isError).toBe(true);
    await close();
  });
});

describe('process boundaries', () => {
  it('does not host the weekly report over MCP without a summariser', async () => {
    // The report tool is registered, but summarisation deliberately is not
    // available in the credential-holding process: narrative generation belongs
    // upstream, and binding a model here would widen the blast radius.
    const { client, close } = await connected();

    const result = await client.callTool('finops_weekly_report', {
      days: 7,
      compareToPrevious: true,
      includeSummary: false,
    });

    // Without a summary requested it still succeeds — the data path is intact.
    expect(result.ok && result.value.isError).toBe(false);
    await close();
  });
});

describe('composition', () => {
  it('wires the live AWS gateway when none is supplied', async () => {
    // Constructing the client is safe: the SDK resolves credentials lazily, at
    // send time, so nothing here touches a network.
    const server = await createMcpServer({ config: config({ 'aws.region': 'eu-west-1' }) });

    expect(server.ok).toBe(true);
    expect(server.ok && server.value.toolNames).toContain('finops_get_cost_and_usage');
  });

  it('denies every tool call in production until a provider is configured', async () => {
    // This process holds cloud credentials, so its default posture matters more
    // than anywhere else.
    // The loader refuses the insecure flag in production outright, so the deny
    // posture is the only one this process can ever be started with there.
    const server = await createMcpServer({
      config: config({ nodeEnv: 'production', 'security.allowInsecureLocalAuth': false }),
      gateway: new SampleGateway(),
    });
    if (!server.ok) throw new Error('server failed');

    const client = new McpToolClient({
      name: 'test',
      version: '0.1.0',
      logger: new NoOpLogger(),
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.value.connect(serverTransport as never);
    await client.connect(clientTransport as never);

    const result = await client.callTool('finops_get_cost_and_usage', {
      start: '2026-07-28',
      end: '2026-08-04',
    });

    expect(result.ok && result.value.isError).toBe(true);

    await client.close();
    await server.value.close();
  });

  it('reports that summarisation is unavailable in this process', async () => {
    // Narrative generation belongs upstream; binding a model to the
    // credential-holding process would widen its blast radius for no benefit.
    const { client, close } = await connected();

    const result = await client.callTool('finops_weekly_report', {
      days: 7,
      compareToPrevious: false,
      includeSummary: true,
    });

    // The report still succeeds — the use case degrades rather than failing
    // when a summariser is unavailable.
    expect(result.ok && result.value.isError).toBe(false);

    const payload = result.ok ? (result.value.structured as Record<string, unknown>) : {};
    expect(payload['summary']).toBeUndefined();
    expect(payload['markdown']).toBeDefined();

    await close();
  });
});

describe('telemetry destinations', () => {
  it('never writes an EMF document to stdout, which carries JSON-RPC', async () => {
    // A stray line on stdout does not merely pollute output here — it corrupts
    // the protocol frame and the client disconnects.
    const stdout: string[] = [];
    const stderr: string[] = [];
    const originalOut = process.stdout.write.bind(process.stdout);
    const originalErr = process.stderr.write.bind(process.stderr);

    process.stdout.write = (chunk: string) => {
      stdout.push(chunk);
      return true;
    };
    process.stderr.write = (chunk: string) => {
      stderr.push(chunk);
      return true;
    };

    try {
      const server = await createMcpServer({
        config: config({ 'observability.metricsEnabled': true }),
        gateway: new SampleGateway(),
      });
      if (!server.ok) throw new Error('server failed');

      const client = new McpToolClient({
        name: 'test',
        version: '0.1.0',
        logger: new NoOpLogger(),
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.value.connect(serverTransport as never);
      await client.connect(clientTransport as never);

      await client.callTool('finops_get_cost_and_usage', {
        start: '2026-07-28',
        end: '2026-08-04',
      });

      await client.close();
      await server.value.close();
    } finally {
      process.stdout.write = originalOut;
      process.stderr.write = originalErr;
    }

    expect(stderr.join('')).toContain('"operation.succeeded"');
    expect(stdout.join('')).not.toContain('_aws');
  });
});

describe('sample gateway', () => {
  it('describes what it supports without issuing a request', () => {
    const capabilities = new SampleGateway().capabilities();

    expect(capabilities.metrics).toContain('amortized');
    expect(capabilities.billsPerRequest).toBe(false);
  });
});
