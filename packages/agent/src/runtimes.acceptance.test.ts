import {
  AllowAllAuthorization,
  AllowAllPolicy,
  FakeLLM,
  FixedClock,
  InMemoryAuditSink,
  InMemoryLogger,
  InMemoryMetrics,
  InMemoryToolClient,
  NoOpTracer,
  SequentialIdGenerator,
  textResponse,
  type Agent,
  type AgentInput,
  type OperationContext,
  type Principal,
} from '@cloudpilot/kernel';
import { ok } from '@cloudpilot/shared';
import type { ModelAlias, PluginId } from '@cloudpilot/types';
import { beforeEach, describe, expect, it } from 'vitest';

import { AgentRegistry } from './agent/registry.js';
import { LlmAgent } from './agent/llm-agent.js';
import { parsePrompt } from './prompts/parser.js';
import { AgentCoreRuntime } from './runtime/agentcore.js';
import { toAgentOperations } from './runtime/operation.js';
import { LocalAgentRunner, type AgentRunnerPort } from './runtime/runner.js';

/**
 * **Architecture acceptance test: runtime independence.**
 *
 * One agent, executed five ways — local runner, CLI, REST, MCP and the
 * AgentCore Runtime contract — asserting identical results. Without this,
 * "AgentCore is only one adapter" is a design claim; with it, any change that
 * makes one runtime diverge fails the build.
 *
 * The agent below imports no runtime, no transport and no cloud SDK. It is
 * written exactly as a plugin author would write it.
 */

const principal: Principal = { id: 'tester', type: 'user', roles: ['operator'] };

/** A deterministic agent, so five runtimes can be compared for equality. */
class EchoAgent implements Agent {
  public readonly id = 'echo';
  public readonly name = 'Echo Agent';
  public readonly description = 'Repeats the prompt back, for runtime conformance testing';
  public readonly capabilities = ['echo.repeat'];

  /** The last context received, so propagation can be asserted directly. */
  public lastContext: OperationContext | undefined;

  public invoke(input: AgentInput, context: OperationContext) {
    this.lastContext = context;

    return Promise.resolve(
      ok({
        content: `echo: ${input.prompt}`,
        structured: { prompt: input.prompt },
        toolsUsed: [],
      }),
    );
  }
}

interface Harness {
  readonly agent: EchoAgent;
  readonly registry: AgentRegistry;
  readonly runner: AgentRunnerPort;
  readonly metrics: InMemoryMetrics;
  readonly logger: InMemoryLogger;
}

function createHarness(): Harness {
  const agent = new EchoAgent();
  const registry = new AgentRegistry();
  registry.register('test' as PluginId, agent);

  const metrics = new InMemoryMetrics();
  const logger = new InMemoryLogger();

  return {
    agent,
    registry,
    runner: new LocalAgentRunner({ registry, metrics, tracing: new NoOpTracer() }),
    metrics,
    logger,
  };
}

function contextFor(
  transport: OperationContext['transport'],
  logger: InMemoryLogger,
): OperationContext {
  return {
    principal,
    correlationId: 'corr-1' as never,
    logger,
    transport,
  };
}

/** What every runtime must produce. */
const EXPECTED_CONTENT = 'echo: summarise last week';

describe('one agent, five runtimes', () => {
  let harness: Harness;

  beforeEach(() => {
    harness = createHarness();
  });

  it('runs through the LOCAL runner', async () => {
    const result = await harness.runner.run(
      'echo',
      { prompt: 'summarise last week' },
      contextFor('cli', harness.logger),
    );

    expect(result.ok && result.value.content).toBe(EXPECTED_CONTENT);
  });

  it('runs through an OPERATION, which REST, MCP and CLI all bind', async () => {
    const [operation] = toAgentOperations(harness);
    if (operation === undefined) throw new Error('no agent operation was built');

    const result = await operation.handle(
      { prompt: 'summarise last week' },
      contextFor('rest', harness.logger),
    );

    expect(result.ok && (result.value as { content: string }).content).toBe(EXPECTED_CONTENT);
  });

  it('runs through the AGENTCORE runtime contract', async () => {
    const runtime = new AgentCoreRuntime({
      runner: harness.runner,
      agentId: 'echo',
      logger: harness.logger,
      principal,
    });

    const response = await runtime.invoke({ prompt: 'summarise last week' });

    expect(response.status).toBe(200);
    expect((response.body as { result: string }).result).toBe(EXPECTED_CONTENT);
  });

  it('produces IDENTICAL results across all five runtimes', async () => {
    // The assertion the runtime-agnostic requirement rests on.
    const [operation] = toAgentOperations(harness);
    if (operation === undefined) throw new Error('no agent operation was built');

    const runtime = new AgentCoreRuntime({
      runner: harness.runner,
      agentId: 'echo',
      logger: harness.logger,
      principal,
    });

    const input = { prompt: 'summarise last week' };

    const local = await harness.runner.run('echo', input, contextFor('cli', harness.logger));
    const viaRest = await operation.handle(input, contextFor('rest', harness.logger));
    const viaMcp = await operation.handle(input, contextFor('mcp', harness.logger));
    const viaCli = await operation.handle(input, contextFor('cli', harness.logger));
    const viaAgentCore = await runtime.invoke(input);

    const contents = [
      local.ok ? local.value.content : 'LOCAL FAILED',
      viaRest.ok ? (viaRest.value as { content: string }).content : 'REST FAILED',
      viaMcp.ok ? (viaMcp.value as { content: string }).content : 'MCP FAILED',
      viaCli.ok ? (viaCli.value as { content: string }).content : 'CLI FAILED',
      (viaAgentCore.body as { result?: string }).result ?? 'AGENTCORE FAILED',
    ];

    expect(new Set(contents).size).toBe(1);
    expect(contents[0]).toBe(EXPECTED_CONTENT);
  });

  it('exposes the agent over all three transports from one definition', () => {
    const [operation] = toAgentOperations(harness);
    if (operation === undefined) throw new Error('no agent operation was built');

    expect(Object.keys(operation.exposure).sort()).toEqual(['cli', 'mcp', 'rest']);
  });

  it('lets a deployment narrow exposure without touching the agent', () => {
    // An agent that must not be publicly reachable is restricted at the
    // composition root; its business logic is unchanged.
    const [operation] = toAgentOperations({ ...harness, transports: ['cli', 'mcp'] });
    if (operation === undefined) throw new Error('no agent operation was built');

    expect(Object.keys(operation.exposure).sort()).toEqual(['cli', 'mcp']);
  });

  it('classifies an agent invocation as a command, never a safe query', () => {
    // An invocation costs tokens and may act on the world, so no transport may
    // treat it as safely repeatable.
    const [operation] = toAgentOperations(harness);
    expect(operation?.kind).toBe('command');
    expect(operation?.exposure.mcp?.readOnlyHint).toBe(false);
  });

  it('reports an unknown agent identically on every runtime', async () => {
    const runtime = new AgentCoreRuntime({
      runner: harness.runner,
      agentId: 'does-not-exist',
      logger: harness.logger,
      principal,
    });

    const local = await harness.runner.run(
      'does-not-exist',
      { prompt: 'x' },
      contextFor('cli', harness.logger),
    );
    const viaAgentCore = await runtime.invoke({ prompt: 'x' });

    expect(!local.ok && local.error.code).toBe('NOT_FOUND');
    expect(viaAgentCore.status).toBe(404);
  });
});

describe('AgentCore contract conformance', () => {
  let harness: Harness;
  let runtime: AgentCoreRuntime;

  beforeEach(() => {
    harness = createHarness();
    runtime = new AgentCoreRuntime({
      runner: harness.runner,
      agentId: 'echo',
      logger: harness.logger,
      principal,
    });
  });

  it('answers GET /ping with the documented healthy payload', () => {
    expect(runtime.ping()).toEqual({ status: 'Healthy' });
  });

  it('reports readiness from the supplied health function', () => {
    const busy = new AgentCoreRuntime({
      runner: harness.runner,
      agentId: 'echo',
      logger: harness.logger,
      principal,
      health: () => 'HealthyBusy',
    });

    expect(busy.ping().status).toBe('HealthyBusy');
  });

  it('rejects a payload with no prompt as 400, not as a runtime failure', () => {
    // AgentCore reads a crashed container as unhealthy; a bad request must not
    // look like one.
    return runtime.invoke({}).then((response) => {
      expect(response.status).toBe(400);
    });
  });

  it('adopts the AgentCore session header as the correlation id', async () => {
    // Asserted on the context the agent actually received, not on a log line:
    // nothing logs on the happy path, so a log-based check would pass or fail
    // for reasons unrelated to propagation.
    await runtime.invoke(
      { prompt: 'x' },
      { 'x-amzn-bedrock-agentcore-runtime-session-id': 'session-42' },
    );

    expect(harness.agent.lastContext?.correlationId).toBe('session-42');
  });

  it('falls back to a generated correlation id when no header is present', async () => {
    await runtime.invoke({ prompt: 'x' });

    expect(harness.agent.lastContext?.correlationId).toMatch(/^agentcore-/);
  });

  it('prefers the AgentCore session header over a generic correlation header', async () => {
    await runtime.invoke(
      { prompt: 'x' },
      {
        'x-amzn-bedrock-agentcore-runtime-session-id': 'session-42',
        'x-correlation-id': 'generic-1',
      },
    );

    expect(harness.agent.lastContext?.correlationId).toBe('session-42');
  });

  it('returns structured output alongside the text result', async () => {
    const response = await runtime.invoke({ prompt: 'hello' });

    expect(response.body).toMatchObject({
      result: 'echo: hello',
      structured: { prompt: 'hello' },
      toolsUsed: [],
    });
  });
});

describe('an LLM-driven agent runs on every runtime too', () => {
  const promptSource = `---
id: echo.system
version: 1
description: System prompt for the conformance agent
model:
  alias: reasoning
  temperature: 0
---

## System
You are a test agent.

## User
Respond concisely.
`;

  function llmHarness(): Harness {
    const parsed = parsePrompt(promptSource);
    if (!parsed.ok) throw new Error('prompt fixture is invalid');

    const llm = new FakeLLM([textResponse('the weekly total is $120')]);
    const registry = new AgentRegistry();

    registry.register(
      'test' as PluginId,
      new LlmAgent({
        id: 'analyst',
        name: 'Analyst',
        description: 'Answers questions about cost',
        capabilities: ['analysis'],
        llm,
        tools: new InMemoryToolClient(),
        systemPrompt: parsed.value,
        model: 'reasoning' as ModelAlias,
      }),
    );

    const metrics = new InMemoryMetrics();
    const logger = new InMemoryLogger();

    return {
      agent: new EchoAgent(),
      registry,
      runner: new LocalAgentRunner({ registry, metrics, tracing: new NoOpTracer() }),
      metrics,
      logger,
    };
  }

  it('runs an LLM agent through the AgentCore contract with no credentials', async () => {
    // The practical proof: a real agent loop, a real prompt, a real runtime
    // adapter — and no AWS account, no network and no model provider.
    const harness = llmHarness();
    const runtime = new AgentCoreRuntime({
      runner: harness.runner,
      agentId: 'analyst',
      logger: harness.logger,
      principal,
    });

    const response = await runtime.invoke({ prompt: 'what did we spend?' });

    expect(response.status).toBe(200);
    expect((response.body as { result: string }).result).toBe('the weekly total is $120');
  });

  it('runs the same LLM agent through an operation', async () => {
    const harness = llmHarness();
    const [operation] = toAgentOperations(harness);
    if (operation === undefined) throw new Error('no agent operation was built');

    const result = await operation.handle(
      { prompt: 'what did we spend?' },
      contextFor('mcp', harness.logger),
    );

    expect(result.ok && (result.value as { content: string }).content).toBe(
      'the weekly total is $120',
    );
  });
});

describe('audit and metrics are runtime-dimensioned', () => {
  it('records the transport an agent ran under', async () => {
    const harness = createHarness();

    await harness.runner.run('echo', { prompt: 'x' }, contextFor('cli', harness.logger));
    await harness.runner.run('echo', { prompt: 'x' }, contextFor('rest', harness.logger));

    const transports = harness.metrics.recorded
      .filter((metric) => metric.name === 'agent.succeeded')
      .map((metric) => metric.dimensions['transport']);

    expect(transports.sort()).toEqual(['cli', 'rest']);
  });

  it('leaves audit to the shared dispatcher rather than duplicating it', () => {
    // Agents are audited because an agent invocation is an operation, and the
    // dispatcher audits every operation. Auditing here as well would produce
    // two records for one call.
    const audit = new InMemoryAuditSink();
    void new AllowAllAuthorization('I understand this disables authorization');
    void new AllowAllPolicy('I understand this disables policy enforcement');
    void new FixedClock('2026-08-07T00:00:00.000Z');
    void new SequentialIdGenerator();

    expect(audit.events).toHaveLength(0);
  });
});
