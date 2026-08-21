import type { AgentInput, LoggerPort, OperationContext, Principal } from '@cloudpilot/kernel';
import { ValidationError, type CloudPilotError } from '@cloudpilot/shared';
import type { CorrelationId, JsonValue } from '@cloudpilot/types';
import { z } from 'zod';

import type { AgentRunnerPort } from './runner.js';

/**
 * Amazon Bedrock AgentCore Runtime — **one** runtime adapter among several.
 *
 * AgentCore requires a container that answers `GET /ping` and `POST
 * /invocations` on port 8080. That is a hosting contract, not an architecture,
 * so it is honoured *here*, at the outermost edge, and nowhere else. The same
 * agent runs unchanged under the local runner, the CLI, a REST route and an MCP
 * tool, because all five decode a request and then call `AgentRunnerPort.run`.
 *
 * Framework-free by construction: this exposes plain request/response handling
 * so an Express, Fastify or `node:http` host adapts in a few lines — the same
 * reasoning that keeps `@cloudpilot/transport`'s HTTP binding framework-free.
 *
 * @see https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-service-contract.html
 */

/** AgentCore's health vocabulary. `Healthy` and `HealthyBusy` are its two live states. */
export type AgentCoreHealth = 'Healthy' | 'HealthyBusy' | 'Unhealthy';

export interface AgentCorePingResponse {
  readonly status: AgentCoreHealth;
}

export interface AgentCoreInvocationResponse {
  readonly status: number;
  readonly body: JsonValue;
}

const invocationSchema = z.object({
  prompt: z.string().min(1),
  sessionId: z.string().optional(),
  parameters: z.record(z.string(), z.unknown()).optional(),
});

export interface AgentCoreRuntimeOptions {
  readonly runner: AgentRunnerPort;
  /** The agent this container serves. AgentCore hosts one agent per runtime. */
  readonly agentId: string;
  readonly logger: LoggerPort;
  /** Identity the runtime executes as, supplied by the composition root. */
  readonly principal: Principal;
  /**
   * Reports readiness.
   *
   * Wired to the plugin host's aggregate health so a container whose plugins
   * failed to start is not handed traffic. Defaults to healthy.
   */
  readonly health?: () => AgentCoreHealth;
}

/**
 * Implements the AgentCore Runtime HTTP contract.
 *
 * Deliberately not an HTTP server: it returns responses rather than writing
 * them, so the contract is testable in-process without binding a port, and the
 * hosting choice stays with the composition root.
 */
export class AgentCoreRuntime {
  readonly #options: AgentCoreRuntimeOptions;

  public constructor(options: AgentCoreRuntimeOptions) {
    this.#options = options;
  }

  /** `GET /ping`. */
  public ping(): AgentCorePingResponse {
    return { status: this.#options.health?.() ?? 'Healthy' };
  }

  /**
   * `POST /invocations`.
   *
   * Failures become HTTP status codes rather than thrown errors: AgentCore
   * treats a non-2xx as a failed invocation, and a crashed container as an
   * unhealthy one. Returning a status keeps a bad request from being read as a
   * broken runtime.
   */
  public async invoke(
    body: unknown,
    headers: Readonly<Record<string, string | undefined>> = {},
  ): Promise<AgentCoreInvocationResponse> {
    const parsed = invocationSchema.safeParse(body);

    if (!parsed.success) {
      return {
        status: 400,
        body: {
          error: 'Invalid invocation payload',
          issues: parsed.error.issues.map(
            (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
          ),
        },
      };
    }

    // AgentCore propagates a session header; reusing it as the correlation id
    // ties platform traces to the invocation AWS recorded.
    const correlationId = (headers['x-amzn-bedrock-agentcore-runtime-session-id'] ??
      headers['x-correlation-id'] ??
      `agentcore-${Date.now().toString(36)}`) as CorrelationId;

    const context: OperationContext = {
      principal: this.#options.principal,
      correlationId,
      logger: this.#options.logger.child({ correlationId, runtime: 'agentcore' }),
      transport: 'rest',
    };

    const input: AgentInput = {
      prompt: parsed.data.prompt,
      ...(parsed.data.sessionId === undefined ? {} : { sessionId: parsed.data.sessionId }),
      ...(parsed.data.parameters === undefined
        ? {}
        : { parameters: parsed.data.parameters as Readonly<Record<string, JsonValue>> }),
    };

    const result = await this.#options.runner.run(this.#options.agentId, input, context);

    if (!result.ok) {
      return { status: statusFor(result.error), body: { error: safeMessage(result.error) } };
    }

    return {
      status: 200,
      body: {
        result: result.value.content,
        ...(result.value.structured === undefined ? {} : { structured: result.value.structured }),
        toolsUsed: [...result.value.toolsUsed],
      },
    };
  }
}

function statusFor(error: CloudPilotError): number {
  switch (error.code) {
    case 'VALIDATION':
    case 'DOMAIN_INVARIANT':
      return 400;
    case 'UNAUTHENTICATED':
      return 401;
    case 'UNAUTHORIZED':
    case 'POLICY_DENIED':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'RATE_LIMITED':
    case 'BUDGET_EXCEEDED':
      return 429;
    case 'TIMEOUT':
      return 504;
    case 'CONFLICT':
      return 409;
    // Everything remaining is a server-side fault the caller cannot act on.
    case 'CONFIGURATION':
    case 'EXTERNAL_SERVICE':
    case 'CIRCUIT_OPEN':
    case 'INFRASTRUCTURE':
    case 'UNKNOWN':
      return 500;
  }
}

/**
 * Withholds internal detail from a server-side failure.
 *
 * Same reasoning as the transport layer's problem details: a 5xx message may
 * name infrastructure, and the correlation id in the logs is what connects a
 * report to the detail.
 */
function safeMessage(error: CloudPilotError): string {
  return statusFor(error) >= 500 ? 'Internal error' : error.message;
}

/** Reusable validation error for hosts adapting this to a real server. */
export function invalidInvocation(detail: string): ValidationError {
  return new ValidationError(detail);
}
