import type { JsonSchema, JsonValue } from '@cloudpilot/types';

/**
 * The platform's own view of the MCP surface.
 *
 * These types exist so `@modelcontextprotocol/sdk` shapes never cross this
 * package's boundary — the same anti-corruption discipline applied to
 * `@cloudpilot/aws`, and for the same reason: MCP is a versioned spec whose SDK
 * types churn, and a caller that pattern-matched on them would inherit that
 * churn. `src/surface.test.ts` enforces it mechanically.
 */

export interface McpToolDefinition {
  /** Unique within a server. Namespaced by convention: `finops_get_cost_and_usage`. */
  readonly name: string;
  /**
   * Read by the model when choosing a tool, so it is written for an LLM
   * audience rather than for a developer browsing an API reference.
   */
  readonly description: string;
  readonly inputSchema: JsonSchema;
  /** Advertised to the client so an agent can reason about safety before calling. */
  readonly readOnly: boolean;
  readonly destructive: boolean;
  /** Invoked with input the server has already validated against `inputSchema`. */
  handle(input: JsonValue): Promise<McpToolOutcome>;
}

/**
 * The result of running a tool.
 *
 * `isError: true` means the tool ran and reported a problem — information the
 * model should reason about. A tool that could not be reached at all is a
 * transport failure and surfaces as a failed `PortResult` instead, because an
 * agent should retry one and not the other.
 */
export interface McpToolOutcome {
  readonly content: string;
  readonly structured?: JsonValue;
  readonly isError: boolean;
}

export interface McpServerInfo {
  readonly name: string;
  readonly version: string;
}

/**
 * A message channel an MCP peer speaks over.
 *
 * Structurally compatible with the SDK's `Transport`, but declared here so that
 * type does not appear in this package's public signatures. Without it,
 * `connect(transport: Transport)` would put an SDK type on the boundary and
 * every caller would inherit the spec's churn — the exact coupling this package
 * exists to prevent.
 *
 * Messages are `unknown` rather than `JSONRPCMessage`: nothing outside the SDK
 * needs to inspect the envelope, and naming that type would reintroduce the
 * leak one level down.
 */
export interface McpTransport {
  start(): Promise<void>;
  send(message: unknown, options?: unknown): Promise<void>;
  close(): Promise<void>;
  onclose?: (() => void) | undefined;
  onerror?: ((error: Error) => void) | undefined;
  onmessage?: ((message: unknown, extra?: unknown) => void) | undefined;
  sessionId?: string | undefined;
  setProtocolVersion?: ((version: string) => void) | undefined;
}
