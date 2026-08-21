import { defineOperation, type AgentInput, type OperationDefinition } from '@cloudpilot/kernel';
import { ok } from '@cloudpilot/shared';
import type { JsonValue, OperationId } from '@cloudpilot/types';
import { z } from 'zod';

import type { AgentRegistry } from '../agent/registry.js';
import type { AgentRunnerPort } from './runner.js';

/**
 * Exposes agents as ordinary operations.
 *
 * This is the whole trick behind "the same agent over REST, MCP and CLI": an
 * agent invocation *is* an operation, so `@cloudpilot/transport` binds it to
 * every protocol for free, and it inherits the shared pipeline — validation,
 * authentication, authorization, policy, tracing, audit — without a line of
 * agent-specific plumbing per transport.
 *
 * Writing three bespoke bindings instead would have produced three places for
 * the guarantees to drift, which is the failure the transport layer was built
 * to prevent.
 */

const agentInputSchema = z.object({
  prompt: z.string().min(1).describe('What the agent should do'),
  sessionId: z.string().optional().describe('Groups related invocations into one conversation'),
  parameters: z.record(z.string(), z.unknown()).optional().describe('Agent-specific parameters'),
});

const agentOutputSchema = z.object({
  content: z.string(),
  structured: z.unknown().optional(),
  toolsUsed: z.array(z.string()),
});

export interface AgentOperationOptions {
  readonly registry: AgentRegistry;
  readonly runner: AgentRunnerPort;
  /**
   * Transports each agent operation is exposed over.
   *
   * Defaults to all three. A deployment may narrow it — an agent that must not
   * be publicly reachable is exposed over `cli` and `mcp` only, with no code
   * change to the agent itself.
   */
  readonly transports?: readonly ('rest' | 'mcp' | 'cli')[];
}

/** Builds one operation per registered agent. */
export function toAgentOperations(options: AgentOperationOptions): readonly OperationDefinition[] {
  const transports = options.transports ?? ['rest', 'mcp', 'cli'];

  return options.registry.all().map(({ agent }) => {
    const slug = agent.id.replaceAll('.', '_');

    return defineOperation({
      id: `agents.${agent.id}.invoke` as OperationId,
      // Doubles as the MCP tool description a model reads, so it states what
      // the agent does rather than that it is an agent.
      summary: agent.description,
      // A command, not a query: an agent invocation costs tokens and may act on
      // the world, so it must never be treated as safely repeatable.
      kind: 'command',
      input: agentInputSchema,
      output: agentOutputSchema,
      auth: 'required',
      policy: { action: `agent.${agent.id}.invoke`, resourceType: 'agent' },
      exposure: {
        ...(transports.includes('rest')
          ? { rest: { method: 'POST' as const, path: `/agents/${agent.id}/invoke` } }
          : {}),
        ...(transports.includes('mcp')
          ? { mcp: { toolName: `agent_${slug}`, readOnlyHint: false, destructiveHint: false } }
          : {}),
        ...(transports.includes('cli') ? { cli: { command: `agent:${agent.id}` } } : {}),
      },

      handle: async (input, context) => {
        const agentInput: AgentInput = {
          prompt: input.prompt,
          ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
          ...(input.parameters === undefined
            ? {}
            : { parameters: input.parameters as Readonly<Record<string, JsonValue>> }),
        };

        const result = await options.runner.run(agent.id, agentInput, context);
        if (!result.ok) return result;

        return ok({
          content: result.value.content,
          ...(result.value.structured === undefined ? {} : { structured: result.value.structured }),
          toolsUsed: [...result.value.toolsUsed],
        });
      },
    });
  });
}
