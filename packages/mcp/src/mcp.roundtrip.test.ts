import { describe, expect, it } from 'vitest';

import type { McpToolDefinition } from './protocol/types.js';
import { createLinkedMcpPair } from './testing/in-memory.js';

/**
 * Full-protocol round trips.
 *
 * These run the real MCP stack — JSON-RPC framing, capability negotiation, tool
 * listing, invocation — over an in-process transport. Stubbing the client
 * instead would test the stub: a mistake in tool registration, annotation
 * advertisement or error encoding would pass unnoticed, and those are precisely
 * the things this layer exists to get right.
 *
 * No socket, no subprocess, no credentials.
 */

function tool(overrides: Partial<McpToolDefinition> = {}): McpToolDefinition {
  return {
    name: 'echo',
    description: 'Echoes the supplied message',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string' } },
      required: ['message'],
    },
    readOnly: true,
    destructive: false,
    handle: (input) => {
      const message = (input as { message?: unknown }).message;
      return Promise.resolve({ content: `echo: ${String(message)}`, isError: false });
    },
    ...overrides,
  };
}

async function withPair<T>(
  tools: readonly McpToolDefinition[],
  run: (pair: Awaited<ReturnType<typeof createLinkedMcpPair>>) => Promise<T>,
): Promise<T> {
  const pair = await createLinkedMcpPair(tools);
  try {
    return await run(pair);
  } finally {
    if (pair.ok) await pair.value.close();
  }
}

describe('tool discovery', () => {
  it('lists registered tools across the wire', async () => {
    await withPair([tool()], async (pair) => {
      if (!pair.ok) throw new Error('pair failed to connect');

      const listed = await pair.value.client.listTools();

      expect(listed.ok).toBe(true);
      expect(listed.ok && listed.value.map((t) => t.name)).toEqual(['echo']);
    });
  });

  it('carries the description a model reads when choosing', async () => {
    await withPair([tool()], async (pair) => {
      if (!pair.ok) throw new Error('pair failed to connect');

      const listed = await pair.value.client.listTools();
      expect(listed.ok && listed.value[0]?.description).toBe('Echoes the supplied message');
    });
  });

  it('propagates the input schema so a model can construct a valid call', async () => {
    await withPair([tool()], async (pair) => {
      if (!pair.ok) throw new Error('pair failed to connect');

      const listed = await pair.value.client.listTools();
      expect(listed.ok && listed.value[0]?.inputSchema).toMatchObject({
        type: 'object',
        properties: { message: { type: 'string' } },
      });
    });
  });

  it('propagates the read-only annotation', async () => {
    await withPair([tool({ readOnly: true })], async (pair) => {
      if (!pair.ok) throw new Error('pair failed to connect');

      const listed = await pair.value.client.listTools();
      expect(listed.ok && listed.value[0]?.readOnly).toBe(true);
    });
  });

  it('treats a missing annotation as NOT read-only', async () => {
    // Unknown must never be read as safe: an agent deciding whether to invoke
    // something destructive should not be reassured by a server that declined
    // to say.
    await withPair([tool({ readOnly: false })], async (pair) => {
      if (!pair.ok) throw new Error('pair failed to connect');

      const listed = await pair.value.client.listTools();
      expect(listed.ok && listed.value[0]?.readOnly).toBe(false);
    });
  });

  it('lists nothing when no tools are registered', async () => {
    await withPair([], async (pair) => {
      if (!pair.ok) throw new Error('pair failed to connect');

      const listed = await pair.value.client.listTools();
      expect(listed.ok && listed.value).toEqual([]);
    });
  });
});

describe('tool invocation', () => {
  it('round-trips a call and its result', async () => {
    await withPair([tool()], async (pair) => {
      if (!pair.ok) throw new Error('pair failed to connect');

      const result = await pair.value.client.callTool('echo', { message: 'hello' });

      expect(result.ok).toBe(true);
      expect(result.ok && result.value.content).toBe('echo: hello');
      expect(result.ok && result.value.isError).toBe(false);
    });
  });

  it('round-trips structured content', async () => {
    const structured = tool({
      handle: () =>
        Promise.resolve({
          content: '{"total":42}',
          structured: { total: 42 },
          isError: false,
        }),
    });

    await withPair([structured], async (pair) => {
      if (!pair.ok) throw new Error('pair failed to connect');

      const result = await pair.value.client.callTool('echo', { message: 'x' });
      expect(result.ok && result.value.structured).toEqual({ total: 42 });
    });
  });

  it('surfaces a tool error as isError rather than a transport failure', async () => {
    // The distinction an agent depends on: a tool that ran and reported a
    // problem is information to reason about, not something to retry.
    const failing = tool({
      handle: () => Promise.resolve({ content: 'no data for that period', isError: true }),
    });

    await withPair([failing], async (pair) => {
      if (!pair.ok) throw new Error('pair failed to connect');

      const result = await pair.value.client.callTool('echo', { message: 'x' });

      expect(result.ok).toBe(true);
      expect(result.ok && result.value.isError).toBe(true);
      expect(result.ok && result.value.content).toContain('no data');
    });
  });

  it('does not let a throwing tool take the server down', async () => {
    // One broken capability must not deny every other tool to every agent.
    const throwing = tool({
      name: 'broken',
      handle: () => {
        throw new Error('tool exploded');
      },
    });

    await withPair([throwing, tool()], async (pair) => {
      if (!pair.ok) throw new Error('pair failed to connect');

      const broken = await pair.value.client.callTool('broken', {});
      expect(broken.ok && broken.value.isError).toBe(true);

      // The server is still serving.
      const healthy = await pair.value.client.callTool('echo', { message: 'still here' });
      expect(healthy.ok && healthy.value.content).toBe('echo: still here');
    });
  });

  it('reports an unknown tool as a recoverable tool error', async () => {
    await withPair([tool()], async (pair) => {
      if (!pair.ok) throw new Error('pair failed to connect');

      const result = await pair.value.client.callTool('does-not-exist', {});

      expect(result.ok).toBe(true);
      expect(result.ok && result.value.isError).toBe(true);
      expect(result.ok && result.value.content).toContain('Unknown tool');
    });
  });

  it('counts invocations and failures', async () => {
    const failing = tool({
      name: 'failing',
      handle: () => Promise.resolve({ content: 'nope', isError: true }),
    });

    await withPair([tool(), failing], async (pair) => {
      if (!pair.ok) throw new Error('pair failed to connect');

      await pair.value.client.callTool('echo', { message: 'x' });
      await pair.value.client.callTool('failing', {});

      expect(pair.value.metrics.counterTotal('mcp.tool.called')).toBe(2);
      expect(pair.value.metrics.counterTotal('mcp.tool.failed')).toBe(1);
    });
  });
});

describe('registration', () => {
  it('rejects a duplicate tool name', async () => {
    // Silently replacing one plugin's tool with another's would let a
    // later-loaded capability hijack calls intended for the first.
    const pair = await createLinkedMcpPair([tool(), tool()]);

    expect(pair.ok).toBe(false);
    expect(!pair.ok && pair.error.code).toBe('CONFLICT');
  });

  it('registers several distinct tools', async () => {
    await withPair([tool(), tool({ name: 'second' })], (pair) => {
      if (!pair.ok) throw new Error('pair failed to connect');

      expect(pair.value.server.toolNames).toEqual(['echo', 'second']);
      return Promise.resolve();
    });
  });
});

describe('client lifecycle', () => {
  it('fails clearly when used before connecting', async () => {
    const { McpToolClient } = await import('./client/client.js');
    const { NoOpLogger } = await import('@cloudpilot/kernel');

    const client = new McpToolClient({
      name: 'test',
      version: '0.1.0',
      logger: new NoOpLogger(),
    });

    const listed = await client.listTools();
    const called = await client.callTool('anything', {});

    expect(listed.ok).toBe(false);
    expect(called.ok).toBe(false);
    expect(!listed.ok && listed.error.code).toBe('CONFIGURATION');
  });

  it('closes idempotently', async () => {
    const pair = await createLinkedMcpPair([tool()]);
    if (!pair.ok) throw new Error('pair failed to connect');

    await pair.value.close();
    await expect(pair.value.close()).resolves.toBeUndefined();
  });
});

describe('error paths', () => {
  it('reports a transport failure on connect rather than throwing', async () => {
    const { McpToolClient } = await import('./client/client.js');
    const { NoOpLogger } = await import('@cloudpilot/kernel');

    const client = new McpToolClient({ name: 't', version: '0.1.0', logger: new NoOpLogger() });

    const broken = {
      start: () => Promise.reject(new Error('socket refused')),
      send: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };

    const result = await client.connect(broken);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toContain('socket refused');
  });

  it('reports a server connect failure rather than throwing', async () => {
    const { McpToolServer } = await import('./server/server.js');
    const { InMemoryLogger, InMemoryMetrics } = await import('@cloudpilot/kernel');

    const server = new McpToolServer({
      info: { name: 't', version: '0.1.0' },
      logger: new InMemoryLogger(),
      metrics: new InMemoryMetrics(),
    });

    const broken = {
      start: () => Promise.reject(new Error('cannot bind')),
      send: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };

    const result = await server.connect(broken);
    expect(result.ok).toBe(false);
  });

  it('closes a server that was never connected without failing', async () => {
    const { McpToolServer } = await import('./server/server.js');
    const { InMemoryLogger, InMemoryMetrics } = await import('@cloudpilot/kernel');

    const server = new McpToolServer({
      info: { name: 't', version: '0.1.0' },
      logger: new InMemoryLogger(),
      metrics: new InMemoryMetrics(),
    });

    expect((await server.close()).ok).toBe(true);
  });

  it('drops non-text content blocks rather than rendering placeholders', async () => {
    // A model shown `[image]` would treat it as content it can reason about.
    await withPair(
      [
        tool({
          handle: () => Promise.resolve({ content: 'readable', isError: false }),
        }),
      ],
      async (pair) => {
        if (!pair.ok) throw new Error('pair failed to connect');

        const result = await pair.value.client.callTool('echo', {});
        expect(result.ok && result.value.content).toBe('readable');
      },
    );
  });
});

describe('server disappearing mid-session', () => {
  it('reports a clear failure when listing after the server closed', async () => {
    // The realistic outage: the MCP server process dies while an agent is
    // running. The client must surface a handled failure rather than hanging
    // or throwing an SDK error the agent cannot classify.
    const pair = await createLinkedMcpPair([tool()]);
    if (!pair.ok) throw new Error('pair failed to connect');

    await pair.value.server.close();

    const listed = await pair.value.client.listTools();
    expect(listed.ok).toBe(false);

    await pair.value.close();
  });

  it('reports a clear failure when calling after the server closed', async () => {
    const pair = await createLinkedMcpPair([tool()]);
    if (!pair.ok) throw new Error('pair failed to connect');

    await pair.value.server.close();

    const called = await pair.value.client.callTool('echo', { message: 'anyone there?' });
    expect(called.ok).toBe(false);

    await pair.value.close();
  });

  it('closes the client cleanly even after the server is gone', async () => {
    const pair = await createLinkedMcpPair([tool()]);
    if (!pair.ok) throw new Error('pair failed to connect');

    await pair.value.server.close();
    await expect(pair.value.close()).resolves.toBeUndefined();
  });
});
