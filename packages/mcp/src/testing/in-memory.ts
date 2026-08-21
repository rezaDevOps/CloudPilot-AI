import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { InMemoryLogger, InMemoryMetrics } from '@cloudpilot/kernel';
import type { CloudPilotError } from '@cloudpilot/shared';
import type { Result } from '@cloudpilot/types';

import type { McpToolDefinition, McpTransport } from '../protocol/types.js';
import { McpToolClient } from '../client/client.js';
import { McpToolServer } from '../server/server.js';

export interface LinkedMcpPair {
  readonly server: McpToolServer;
  readonly client: McpToolClient;
  readonly logger: InMemoryLogger;
  readonly metrics: InMemoryMetrics;
  close(): Promise<void>;
}

/**
 * A connected server/client pair over an in-process transport.
 *
 * The whole MCP round trip — JSON-RPC framing, capability negotiation, tool
 * listing, invocation — runs for real, with no socket, no subprocess and no
 * credentials. That matters because the alternative is stubbing the client,
 * which would test the stub rather than the protocol: a mistake in tool
 * registration or schema advertisement would pass unnoticed.
 */
export async function createLinkedMcpPair(
  tools: readonly McpToolDefinition[] = [],
): Promise<Result<LinkedMcpPair, CloudPilotError>> {
  const logger = new InMemoryLogger();
  const metrics = new InMemoryMetrics();

  const server = new McpToolServer({
    info: { name: 'cloudpilot-test', version: '0.1.0' },
    logger,
    metrics,
  });

  const registered = server.registerAll(tools);
  if (!registered.ok) return registered;

  const client = new McpToolClient({
    name: 'cloudpilot-test-client',
    version: '0.1.0',
    logger,
  });

  // The SDK transport is cast to the neutral `McpTransport` here rather than
  // at the call sites. Its callbacks are typed with concrete JSON-RPC envelope
  // types, which under contravariance are not assignable to the `unknown`-typed
  // neutral shape — and widening the neutral type to match would reintroduce the
  // SDK types this package exists to keep off its boundary. The cast is sound
  // because nothing here inspects an envelope.
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair() as unknown as [
    McpTransport,
    McpTransport,
  ];

  const connectedServer = await server.connect(serverTransport);
  if (!connectedServer.ok) return connectedServer;

  const connectedClient = await client.connect(clientTransport);
  if (!connectedClient.ok) return connectedClient;

  return {
    ok: true,
    value: {
      server,
      client,
      logger,
      metrics,
      close: async () => {
        await client.close();
        await server.close();
      },
    },
  };
}
