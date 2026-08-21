import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Enforces the anti-corruption boundary mechanically.
 *
 * MCP is a versioned specification whose SDK types churn between releases. A
 * caller that pattern-matched on `CallToolResult` or `Tool` would inherit that
 * churn, and upgrading the SDK would become a breaking change for every
 * consumer. This suite reads the emitted declarations and fails if any SDK type
 * reaches them.
 *
 * Declarations are the right target: using an SDK type inside a function body
 * leaks nothing; the leak happens when it appears in an exported signature.
 */

const DIST = fileURLToPath(new URL('../dist', import.meta.url));

/** Comments explaining the boundary are not violations of it. */
function stripComments(source: string): string {
  return source.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/\/\/.*$/gm, '');
}

function collect(directory: string, extension: string): readonly string[] {
  const found: string[] = [];

  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.endsWith(extension)) found.push(full);
    }
  };

  walk(directory);
  return found;
}

describe('anti-corruption boundary', () => {
  const declarations = collect(DIST, '.d.ts');

  it('emits declarations to inspect', () => {
    expect(declarations.length).toBeGreaterThan(0);
  });

  it('never references the MCP SDK in an emitted declaration', () => {
    const offenders = declarations
      .filter((file) => stripComments(readFileSync(file, 'utf8')).includes('@modelcontextprotocol'))
      .map((file) => file.slice(DIST.length + 1));

    expect(offenders, 'MCP SDK leaked into the public type surface').toEqual([]);
  });

  it('never names an SDK protocol type in a declaration', () => {
    const sdkTypes = [
      'CallToolRequestSchema',
      'CallToolResult',
      'ListToolsRequestSchema',
      'ListToolsResult',
      'JSONRPCMessage',
      'ServerCapabilities',
      'InMemoryTransport',
      'StdioServerTransport',
    ];

    const offenders = declarations.flatMap((file) => {
      const content = stripComments(readFileSync(file, 'utf8'));
      return sdkTypes
        .filter((name) => content.includes(name))
        .map((name) => `${file.slice(DIST.length + 1)}: ${name}`);
    });

    expect(offenders).toEqual([]);
  });

  it('confines SDK imports to the protocol adapters', () => {
    // SDK usage is legitimate, but only where the protocol is actually spoken.
    const sourceDir = fileURLToPath(new URL('.', import.meta.url));

    const importers = collect(sourceDir, '.ts')
      .filter((file) => !file.endsWith('.test.ts'))
      .filter((file) =>
        stripComments(readFileSync(file, 'utf8')).includes("from '@modelcontextprotocol/sdk"),
      )
      .map((file) => file.slice(sourceDir.length))
      .sort();

    expect(importers).toEqual(['client/client.ts', 'server/server.ts', 'testing/in-memory.ts']);
  });
});
