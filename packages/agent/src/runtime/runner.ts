import type {
  AgentInput,
  AgentOutput,
  MetricsPort,
  OperationContext,
  PortResult,
  TracingPort,
} from '@cloudpilot/kernel';
import { err, ok, toCloudPilotError } from '@cloudpilot/shared';

import type { AgentRegistry } from '../agent/registry.js';

/**
 * The one way an agent is executed.
 *
 * **Every runtime goes through this port.** A local call, a CLI command, a REST
 * request, an MCP tool and an AgentCore invocation all resolve to
 * `run(agentId, input, context)` — so an agent's business logic is written once
 * and cannot acquire a dependency on how it happened to be reached.
 *
 * The corollary matters as much: AgentCore is *an* adapter, not *the* runtime.
 * Nothing below this line knows it exists, so the platform is not hostage to a
 * single execution environment.
 */
export interface AgentRunnerPort {
  run(agentId: string, input: AgentInput, context: OperationContext): PortResult<AgentOutput>;
}

export interface LocalAgentRunnerOptions {
  readonly registry: AgentRegistry;
  readonly metrics: MetricsPort;
  readonly tracing: TracingPort;
}

/**
 * Runs an agent in this process.
 *
 * The reference implementation and the one every other runtime delegates to:
 * the REST binding, the MCP tool and the AgentCore server all decode a request
 * and then call this. Keeping the execution semantics in exactly one place is
 * what stops a behavioural difference creeping in between "invoked locally" and
 * "invoked in production".
 */
export class LocalAgentRunner implements AgentRunnerPort {
  readonly #options: LocalAgentRunnerOptions;

  public constructor(options: LocalAgentRunnerOptions) {
    this.#options = options;
  }

  public async run(
    agentId: string,
    input: AgentInput,
    context: OperationContext,
  ): PortResult<AgentOutput> {
    const found = this.#options.registry.get(agentId);
    if (!found.ok) {
      this.#options.metrics.counter('agent.unknown', 1, { transport: context.transport });
      return found;
    }

    const { agent } = found.value;

    return await this.#options.tracing.withSpan(
      `agent.${agent.id}`,
      async () => {
        const started = Date.now();

        let outcome;
        try {
          outcome = await agent.invoke(input, context);
        } catch (cause: unknown) {
          // An agent is plugin code; a thrown invocation must not escape as an
          // unhandled rejection and take down the runtime hosting it.
          outcome = err(toCloudPilotError(cause, { agent: agent.id }));
        }

        this.#options.metrics.histogram('agent.duration', Date.now() - started, 'Milliseconds', {
          agent: agent.id,
          transport: context.transport,
        });

        this.#options.metrics.counter(outcome.ok ? 'agent.succeeded' : 'agent.failed', 1, {
          agent: agent.id,
          transport: context.transport,
          ...(outcome.ok ? {} : { errorCode: outcome.error.code }),
        });

        if (!outcome.ok) {
          context.logger.warn('Agent invocation failed', {
            agent: agent.id,
            errorCode: outcome.error.code,
          });
          return err(outcome.error);
        }

        return ok(outcome.value);
      },
      { agent: agent.id, transport: context.transport },
    );
  }
}
