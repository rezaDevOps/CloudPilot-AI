import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { loadConfig } from '@cloudpilot/config';

import { createMcpServer } from './server.js';

/**
 * The CloudPilot MCP server.
 *
 * Runs as its own process and is **the only component holding cloud
 * credentials**. Agents, the CLI and the web BFF reach cost data by calling
 * tools here, which is what turns "agents never touch AWS directly" from a
 * naming convention into a process boundary.
 *
 * Speaks stdio, the transport MCP hosts launch a server with.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.ok) {
    process.stderr.write(`${config.error.message}\n`);
    for (const issue of (config.error.context['issues'] as string[] | undefined) ?? []) {
      process.stderr.write(`  - ${issue}\n`);
    }
    process.exitCode = 1;
    return;
  }

  const server = await createMcpServer({ config: config.value });

  if (!server.ok) {
    // stderr, never stdout: stdout carries the JSON-RPC stream, and writing
    // anything else to it corrupts the protocol.
    process.stderr.write(`Failed to start MCP server: ${server.error.message}\n`);
    process.exitCode = 1;
    return;
  }

  const connected = await server.value.connect(new StdioServerTransport() as never);
  if (!connected.ok) {
    process.stderr.write(`Failed to connect transport: ${connected.error.message}\n`);
    process.exitCode = 1;
    return;
  }

  process.stderr.write('CloudPilot MCP server ready\n');
}

await main();
