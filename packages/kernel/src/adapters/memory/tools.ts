import { NotFoundError, err, ok } from '@cloudpilot/shared';
import type { JsonValue } from '@cloudpilot/types';

import type { PortResult } from '../../ports/common.js';
import type { ToolCallResult, ToolClientPort, ToolDescriptor } from '../../ports/tools.js';

/** A tool registered against the in-memory client. */
export interface FakeTool {
  readonly descriptor: ToolDescriptor;
  handle(input: JsonValue): Promise<ToolCallResult> | ToolCallResult;
}

/**
 * A tool client backed by hand-registered fakes.
 *
 * Lets an agent's tool-selection loop be tested without an MCP server, a
 * transport or credentials — the same reasoning that put `FakeLLM` in the
 * kernel rather than in a provider package.
 */
export class InMemoryToolClient implements ToolClientPort {
  readonly #tools = new Map<string, FakeTool>();
  readonly #calls: { name: string; input: JsonValue }[] = [];

  public constructor(tools: readonly FakeTool[] = []) {
    for (const tool of tools) this.#tools.set(tool.descriptor.name, tool);
  }

  /** Every call made, for asserting which tools an agent chose. */
  public get calls(): readonly { name: string; input: JsonValue }[] {
    return this.#calls;
  }

  public register(tool: FakeTool): void {
    this.#tools.set(tool.descriptor.name, tool);
  }

  public listTools(): PortResult<readonly ToolDescriptor[]> {
    return Promise.resolve(ok([...this.#tools.values()].map((tool) => tool.descriptor)));
  }

  public async callTool(name: string, input: JsonValue): PortResult<ToolCallResult> {
    this.#calls.push({ name, input });

    const tool = this.#tools.get(name);
    if (tool === undefined) {
      // A missing tool is a transport-level failure, not a tool error: the call
      // could not be made at all.
      return err(new NotFoundError('Tool is not registered', { context: { name } }));
    }

    return ok(await tool.handle(input));
  }

  public clear(): void {
    this.#calls.length = 0;
  }
}
