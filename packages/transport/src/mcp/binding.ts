import type { McpToolDefinition } from '@cloudpilot/mcp';
import type { OperationDefinition, Principal } from '@cloudpilot/kernel';
import type { JsonValue } from '@cloudpilot/types';

import type { OperationDispatcher } from '../core/dispatcher.js';
import type { OperationRegistry } from '../core/registry.js';
import { toProblemDetails } from '../core/problem.js';
import { toJsonSchema } from '../schema/json-schema.js';

export interface McpBindingOptions {
  readonly registry: OperationRegistry;
  readonly dispatcher: OperationDispatcher;
  /**
   * Identity attributed to tool calls.
   *
   * MCP has no user concept: the server is invoked by an agent runtime, not by
   * a person. The composition root supplies the service principal that agent
   * runs as, so authorization and audit still have a subject rather than
   * silently degrading to anonymous.
   */
  readonly principal: Principal;
}

/**
 * Exposes registered operations as MCP tools.
 *
 * Purely a binding: the tool handler decodes, calls `dispatch`, and encodes.
 * Every guarantee — validation, authorization, policy, audit — comes from the
 * shared pipeline, so a tool cannot be less protected than the REST route
 * backed by the same operation.
 */
export function toMcpTools(options: McpBindingOptions): readonly McpToolDefinition[] {
  return options.registry.forTransport('mcp').map(({ operation }) => toMcpTool(operation, options));
}

function toMcpTool(operation: OperationDefinition, options: McpBindingOptions): McpToolDefinition {
  const exposure = operation.exposure.mcp;
  if (exposure === undefined) {
    throw new Error(`Operation ${operation.id} is not exposed over MCP`);
  }

  return {
    name: exposure.toolName,
    description: operation.summary,
    inputSchema: toJsonSchema(operation.input),
    readOnly: exposure.readOnlyHint,
    destructive: exposure.destructiveHint ?? false,

    handle: async (input) => {
      const result = await options.dispatcher.dispatch({
        operationId: operation.id,
        input,
        principal: options.principal,
        transport: 'mcp',
      });

      if (!result.ok) {
        const problem = toProblemDetails(result.error, 'mcp' as never);

        // Returned as a tool error rather than thrown: the model should be able
        // to read what went wrong and choose differently, which a protocol-level
        // exception would deny it.
        return {
          content: `${problem.title}: ${problem.detail}`,
          isError: true,
        };
      }

      return {
        content: JSON.stringify(result.value.output, null, 2),
        structured: result.value.output as JsonValue,
        isError: false,
      };
    },
  };
}
