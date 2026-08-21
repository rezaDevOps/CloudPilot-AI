/**
 * `@cloudpilot/mcp` — the MCP protocol layer.
 *
 * Holds the protocol and nothing else: it knows no business capability, and the
 * composition root registers whatever tools the loaded plugins contributed.
 *
 * As with `@cloudpilot/aws`, no third-party SDK type crosses this boundary.
 * MCP is a versioned spec whose SDK shapes churn, and a caller that
 * pattern-matched on them would inherit that churn. `src/surface.test.ts`
 * enforces it by inspecting the emitted declarations.
 */
export type {
  McpServerInfo,
  McpToolDefinition,
  McpToolOutcome,
  McpTransport,
} from './protocol/types.js';
