import { describe, expect, it } from 'vitest';

import type { ToolDescriptor } from '../../ports/tools.js';
import { InMemoryToolClient, type FakeTool } from './tools.js';

function descriptor(name: string, readOnly = true): ToolDescriptor {
  return {
    name,
    description: `The ${name} tool`,
    inputSchema: { type: 'object', properties: {} },
    readOnly,
  };
}

function tool(name: string, handle?: FakeTool['handle']): FakeTool {
  return {
    descriptor: descriptor(name),
    handle: handle ?? (() => ({ content: `${name} ran`, isError: false })),
  };
}

describe('tool listing', () => {
  it('lists nothing when no tools are registered', async () => {
    const client = new InMemoryToolClient();
    const listed = await client.listTools();

    expect(listed.ok && listed.value).toEqual([]);
  });

  it('lists registered descriptors', async () => {
    const client = new InMemoryToolClient([tool('alpha'), tool('beta')]);
    const listed = await client.listTools();

    expect(listed.ok && listed.value.map((entry) => entry.name)).toEqual(['alpha', 'beta']);
  });

  it('accepts tools registered after construction', async () => {
    const client = new InMemoryToolClient();
    client.register(tool('late'));

    const listed = await client.listTools();
    expect(listed.ok && listed.value.map((entry) => entry.name)).toEqual(['late']);
  });

  it('carries the read-only flag an agent reasons about', async () => {
    const client = new InMemoryToolClient([
      {
        descriptor: descriptor('mutating', false),
        handle: () => ({ content: '', isError: false }),
      },
    ]);

    const listed = await client.listTools();
    expect(listed.ok && listed.value[0]?.readOnly).toBe(false);
  });
});

describe('tool invocation', () => {
  it('returns the tool outcome', async () => {
    const client = new InMemoryToolClient([tool('alpha')]);
    const result = await client.callTool('alpha', {});

    expect(result.ok && result.value.content).toBe('alpha ran');
    expect(result.ok && result.value.isError).toBe(false);
  });

  it('passes input through to the handler', async () => {
    const client = new InMemoryToolClient([
      tool('echo', (input) => ({ content: JSON.stringify(input), isError: false })),
    ]);

    const result = await client.callTool('echo', { message: 'hi' });
    expect(result.ok && result.value.content).toBe('{"message":"hi"}');
  });

  it('awaits an asynchronous handler', async () => {
    const client = new InMemoryToolClient([
      tool('slow', () => Promise.resolve({ content: 'eventually', isError: false })),
    ]);

    const result = await client.callTool('slow', {});
    expect(result.ok && result.value.content).toBe('eventually');
  });

  it('distinguishes a tool error from a failed call', async () => {
    // A tool that ran and reported a problem is information for the agent to
    // reason about; a tool that could not be reached is worth retrying.
    const client = new InMemoryToolClient([
      tool('failing', () => ({ content: 'no data', isError: true })),
    ]);

    const ranAndFailed = await client.callTool('failing', {});
    expect(ranAndFailed.ok).toBe(true);
    expect(ranAndFailed.ok && ranAndFailed.value.isError).toBe(true);

    const couldNotCall = await client.callTool('absent', {});
    expect(couldNotCall.ok).toBe(false);
    expect(!couldNotCall.ok && couldNotCall.error.code).toBe('NOT_FOUND');
  });

  it('records every call, so an agent’s tool selection is assertable', async () => {
    const client = new InMemoryToolClient([tool('alpha'), tool('beta')]);

    await client.callTool('alpha', { a: 1 });
    await client.callTool('beta', { b: 2 });

    expect(client.calls).toEqual([
      { name: 'alpha', input: { a: 1 } },
      { name: 'beta', input: { b: 2 } },
    ]);
  });

  it('records a call to an unknown tool, which is itself a useful signal', async () => {
    // A model hallucinating a tool name is worth being able to assert on.
    const client = new InMemoryToolClient();
    await client.callTool('imagined', {});

    expect(client.calls.map((call) => call.name)).toEqual(['imagined']);
  });

  it('clears recorded calls', async () => {
    const client = new InMemoryToolClient([tool('alpha')]);
    await client.callTool('alpha', {});
    client.clear();

    expect(client.calls).toEqual([]);
  });
});
