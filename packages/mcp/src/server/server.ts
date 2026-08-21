/* eslint-disable @typescript-eslint/no-deprecated --
 * The SDK steers callers toward the high-level `McpServer`, whose
 * `registerTool` takes a Zod raw shape and derives the schema itself. This
 * server cannot use it: tools arrive from plugins with a JSON Schema already
 * computed by `@cloudpilot/transport`, because the same schema must also feed
 * the REST and CLI surfaces. Handing `McpServer` a Zod shape would mean
 * deriving the schema twice, from two sources, which is exactly the drift the
 * transport layer exists to prevent.
 *
 * The SDK's own guidance permits `Server` for advanced cases, and dynamic
 * registration of pre-computed schemas is one. Revisit if the high-level API
 * gains a raw-JSON-Schema path.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { LoggerPort, MetricsPort } from '@cloudpilot/kernel';
import {
  ConflictError,
  err,
  ok,
  toCloudPilotError,
  type CloudPilotError,
} from '@cloudpilot/shared';
import type { JsonValue, Result } from '@cloudpilot/types';

import type { McpServerInfo, McpToolDefinition, McpTransport } from '../protocol/types.js';

export interface McpServerOptions {
  readonly info: McpServerInfo;
  readonly logger: LoggerPort;
  readonly metrics: MetricsPort;
}

/**
 * An MCP server that hosts platform tools.
 *
 * Holds no tools of its own: the composition root registers whatever the loaded
 * plugins contributed. That is what keeps `packages/mcp` free of any business
 * capability, so adding a Security Agent adds tools here without editing a line
 * of this package.
 *
 * In deployment this runs as its own process and is the sole holder of cloud
 * credentials, which is what makes the "agents never touch AWS directly"
 * boundary a process boundary rather than a naming convention.
 */
export class McpToolServer {
  readonly #tools = new Map<string, McpToolDefinition>();
  readonly #options: McpServerOptions;
  #server: Server | undefined;

  public constructor(options: McpServerOptions) {
    this.#options = options;
  }

  public get toolNames(): readonly string[] {
    return [...this.#tools.keys()].sort();
  }

  /**
   * Registers a tool.
   *
   * A duplicate name fails rather than overwriting: silently replacing one
   * plugin's tool with another's would let a later-loaded capability hijack an
   * earlier one's calls, which is a security problem, not a naming problem.
   */
  public register(tool: McpToolDefinition): Result<void, CloudPilotError> {
    if (this.#tools.has(tool.name)) {
      return err(
        new ConflictError('A tool with this name is already registered', {
          context: { tool: tool.name },
        }),
      );
    }

    this.#tools.set(tool.name, tool);
    return ok(undefined);
  }

  public registerAll(tools: readonly McpToolDefinition[]): Result<void, CloudPilotError> {
    for (const tool of tools) {
      const result = this.register(tool);
      if (!result.ok) return result;
    }
    return ok(undefined);
  }

  /** Connects to a transport and begins serving. */
  public async connect(transport: McpTransport): Promise<Result<void, CloudPilotError>> {
    const server = new Server(
      { name: this.#options.info.name, version: this.#options.info.version },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [...this.#tools.values()].map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint: tool.destructive,
        },
      })),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      const tool = this.#tools.get(name);

      this.#options.metrics.counter('mcp.tool.called', 1, { tool: name });

      if (tool === undefined) {
        this.#options.logger.warn('Unknown tool requested', { tool: name });
        // Reported as a tool error rather than a protocol error so the model
        // can recover by choosing a different tool.
        return {
          content: [{ type: 'text' as const, text: `Unknown tool: ${name}` }],
          isError: true,
        };
      }

      try {
        const outcome = await tool.handle((args ?? {}) as JsonValue);

        if (outcome.isError) {
          this.#options.metrics.counter('mcp.tool.failed', 1, { tool: name });
        }

        return {
          content: [{ type: 'text' as const, text: outcome.content }],
          ...(outcome.structured === undefined
            ? {}
            : { structuredContent: outcome.structured as Record<string, unknown> }),
          isError: outcome.isError,
        };
      } catch (cause: unknown) {
        // A throwing tool must not take the server down: one broken capability
        // would otherwise deny every other tool to every agent.
        const error = toCloudPilotError(cause, { tool: name });
        this.#options.logger.error('Tool threw', error, { tool: name });
        this.#options.metrics.counter('mcp.tool.failed', 1, { tool: name });

        return {
          content: [{ type: 'text' as const, text: error.message }],
          isError: true,
        };
      }
    });

    try {
      await server.connect(transport as never);
      this.#server = server;
      this.#options.logger.info('MCP server connected', { tools: this.#tools.size });
      return ok(undefined);
    } catch (cause: unknown) {
      return err(toCloudPilotError(cause, { phase: 'mcp-connect' }));
    }
  }

  public async close(): Promise<Result<void, CloudPilotError>> {
    if (this.#server === undefined) return ok(undefined);

    try {
      await this.#server.close();
      this.#server = undefined;
      return ok(undefined);
    } catch (cause: unknown) {
      return err(toCloudPilotError(cause, { phase: 'mcp-close' }));
    }
  }
}
