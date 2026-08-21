import type { JsonSchema, JsonValue } from '@cloudpilot/types';

import type { PortResult } from './common.js';
import { createPortToken, type PortToken } from './token.js';

/**
 * A tool as an agent sees it.
 *
 * Deliberately not an MCP type. MCP is the transport the platform happens to
 * use, but an agent should be able to consume tools from any source — a local
 * registry, a future A2A peer — without its loop changing. Naming this
 * `McpTool` would have welded one protocol into the kernel.
 */
export interface ToolDescriptor {
  readonly name: string;
  /** Shown to the model during tool selection, so it is written for an LLM reader. */
  readonly description: string;
  readonly inputSchema: JsonSchema;
  /** Lets an agent reason about safety before invoking. */
  readonly readOnly: boolean;
}

export interface ToolCallResult {
  /** Text payload, which is what a model consumes. */
  readonly content: string;
  /** Machine-readable payload, when the tool produced one. */
  readonly structured?: JsonValue;
  /**
   * True when the tool itself failed.
   *
   * Distinct from a failed `PortResult`: a `PortResult` failure means the call
   * could not be made (transport down, tool unknown), whereas `isError` means
   * the tool ran and reported a problem. An agent handles those differently —
   * the first is worth retrying, the second is information to reason about.
   */
  readonly isError: boolean;
}

/**
 * Client-side tool access.
 *
 * A plugin receives this and never the server side, which is what keeps the
 * credential-holding process a genuine boundary rather than a naming
 * convention.
 */
export interface ToolClientPort {
  listTools(): PortResult<readonly ToolDescriptor[]>;
  callTool(name: string, input: JsonValue): PortResult<ToolCallResult>;
}

export const TOOL_CLIENT_PORT: PortToken<ToolClientPort> = createPortToken(
  'tools.client',
  'Client-side access to registered tools',
);
