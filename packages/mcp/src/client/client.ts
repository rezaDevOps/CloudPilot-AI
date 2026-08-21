import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type {
  LoggerPort,
  ToolCallResult,
  ToolClientPort,
  ToolDescriptor,
} from '@cloudpilot/kernel';
import {
  ConfigurationError,
  err,
  ok,
  toCloudPilotError,
  withTimeout,
  type CloudPilotError,
} from '@cloudpilot/shared';
import type { JsonSchema, JsonValue, Result } from '@cloudpilot/types';

import type { McpTransport } from '../protocol/types.js';

export interface McpToolClientOptions {
  readonly name: string;
  readonly version: string;
  readonly logger: LoggerPort;
  /** Per-call ceiling. A hung tool must not stall an agent indefinitely. */
  readonly callTimeoutMs?: number;
}

const DEFAULT_CALL_TIMEOUT_MS = 30_000;

/**
 * The client half of MCP, exposed as the kernel's neutral `ToolClientPort`.
 *
 * Implementing the kernel port rather than exporting an MCP-shaped interface is
 * what lets an agent's loop stay protocol-agnostic: swapping MCP for a local
 * registry or a future peer protocol changes this binding and nothing above it.
 */
export class McpToolClient implements ToolClientPort {
  readonly #options: McpToolClientOptions;
  #client: Client | undefined;

  public constructor(options: McpToolClientOptions) {
    this.#options = options;
  }

  public async connect(transport: McpTransport): Promise<Result<void, CloudPilotError>> {
    const client = new Client({ name: this.#options.name, version: this.#options.version });

    try {
      await client.connect(transport as never);
      this.#client = client;
      return ok(undefined);
    } catch (cause: unknown) {
      return err(toCloudPilotError(cause, { phase: 'mcp-client-connect' }));
    }
  }

  public async listTools(): Promise<Result<readonly ToolDescriptor[], CloudPilotError>> {
    const client = this.#client;
    if (client === undefined) return err(notConnected());

    try {
      const response = await client.listTools();

      return ok(
        response.tools.map((tool) => ({
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema as JsonSchema,
          // Absent annotations mean "unknown", and unknown must not be read as
          // safe — an agent deciding whether to call something destructive
          // should not be misled by a server that declined to say.
          readOnly: tool.annotations?.readOnlyHint === true,
        })),
      );
    } catch (cause: unknown) {
      return err(toCloudPilotError(cause, { phase: 'mcp-list-tools' }));
    }
  }

  public async callTool(
    name: string,
    input: JsonValue,
  ): Promise<Result<ToolCallResult, CloudPilotError>> {
    const client = this.#client;
    if (client === undefined) return err(notConnected());

    return await withTimeout(
      async () => {
        try {
          const response = await client.callTool({
            name,
            arguments: (input ?? {}) as Record<string, unknown>,
          });

          return ok({
            content: extractText(response.content),
            ...(response.structuredContent === undefined
              ? {}
              : { structured: response.structuredContent as JsonValue }),
            isError: response.isError === true,
          });
        } catch (cause: unknown) {
          return err(toCloudPilotError(cause, { phase: 'mcp-call-tool', tool: name }));
        }
      },
      this.#options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
      `MCP tool ${name}`,
    );
  }

  public async close(): Promise<Result<void, CloudPilotError>> {
    if (this.#client === undefined) return ok(undefined);

    try {
      await this.#client.close();
      this.#client = undefined;
      return ok(undefined);
    } catch (cause: unknown) {
      return err(toCloudPilotError(cause, { phase: 'mcp-client-close' }));
    }
  }
}

function notConnected(): CloudPilotError {
  return new ConfigurationError('MCP client is not connected', {
    context: { hint: 'call connect() before using the client' },
  });
}

/**
 * Flattens MCP content blocks to text.
 *
 * Non-text blocks are dropped rather than rendered as placeholders: a model
 * reading `[image]` would treat it as content it can reason about, which it
 * cannot.
 */
function extractText(content: unknown): string {
  if (!Array.isArray(content)) return '';

  return content
    .filter(
      (block): block is { type: string; text: string } =>
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string',
    )
    .map((block) => block.text)
    .join('\n');
}
