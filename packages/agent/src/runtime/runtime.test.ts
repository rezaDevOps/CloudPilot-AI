import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  InMemoryLogger,
  InMemoryMetrics,
  NoOpTracer,
  type Agent,
  type AgentInput,
  type OperationContext,
  type Principal,
} from '@cloudpilot/kernel';
import {
  ConflictError,
  InfrastructureError,
  UnauthorizedError,
  ValidationError,
  err,
  ok,
} from '@cloudpilot/shared';
import type { PluginId } from '@cloudpilot/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AgentRegistry } from '../agent/registry.js';
import { loadPromptRegistry, readPromptSources } from '../prompts/loader.js';
import { AgentCoreRuntime } from './agentcore.js';
import { LocalAgentRunner } from './runner.js';

const principal: Principal = { id: 'tester', type: 'user', roles: [] };

function context(logger = new InMemoryLogger()): OperationContext {
  return { principal, correlationId: 'c-1' as never, logger, transport: 'cli' };
}

function stubAgent(id: string, behaviour: Agent['invoke']): Agent {
  return {
    id,
    name: id,
    description: `The ${id} agent`,
    capabilities: [`${id}.do`],
    invoke: behaviour,
  };
}

const succeeds: Agent['invoke'] = (input: AgentInput) =>
  Promise.resolve(ok({ content: `ran: ${input.prompt}`, toolsUsed: [] }));

describe('AgentRegistry', () => {
  it('registers and resolves an agent', () => {
    const registry = new AgentRegistry();
    registry.register('finops' as PluginId, stubAgent('alpha', succeeds));

    const found = registry.get('alpha');
    expect(found.ok && found.value.pluginId).toBe('finops');
    expect(registry.size).toBe(1);
  });

  it('rejects a duplicate id, naming both plugins', () => {
    // Agent ids appear in audit records and metric dimensions; letting a later
    // plugin shadow an earlier one would misattribute both.
    const registry = new AgentRegistry();
    registry.register('finops' as PluginId, stubAgent('alpha', succeeds));

    const clash = registry.register('security' as PluginId, stubAgent('alpha', succeeds));

    expect(clash.ok).toBe(false);
    expect(!clash.ok && clash.error).toBeInstanceOf(ConflictError);
    expect(!clash.ok && clash.error.context).toMatchObject({
      existingPlugin: 'finops',
      attemptedPlugin: 'security',
    });
  });

  it('registers many at once and stops on the first conflict', () => {
    const registry = new AgentRegistry();

    const result = registry.registerAll('finops' as PluginId, [
      stubAgent('alpha', succeeds),
      stubAgent('alpha', succeeds),
    ]);

    expect(result.ok).toBe(false);
    expect(registry.size).toBe(1);
  });

  it('lists available agents when one is not found', () => {
    const registry = new AgentRegistry();
    registry.register('finops' as PluginId, stubAgent('alpha', succeeds));

    const missing = registry.get('nope');
    expect(!missing.ok && missing.error.context).toMatchObject({ available: ['alpha'] });
  });

  it('reports membership', () => {
    const registry = new AgentRegistry();
    registry.register('finops' as PluginId, stubAgent('alpha', succeeds));

    expect(registry.has('alpha')).toBe(true);
    expect(registry.has('beta')).toBe(false);
  });

  it('finds agents by advertised capability, for routing between them', () => {
    const registry = new AgentRegistry();
    registry.register('finops' as PluginId, stubAgent('alpha', succeeds));
    registry.register('security' as PluginId, stubAgent('beta', succeeds));

    expect(registry.withCapability('alpha.do').map((entry) => entry.agent.id)).toEqual(['alpha']);
    expect(registry.withCapability('nothing.do')).toEqual([]);
  });
});

describe('LocalAgentRunner', () => {
  function runnerFor(agent: Agent): {
    runner: LocalAgentRunner;
    metrics: InMemoryMetrics;
  } {
    const registry = new AgentRegistry();
    registry.register('test' as PluginId, agent);
    const metrics = new InMemoryMetrics();

    return {
      runner: new LocalAgentRunner({ registry, metrics, tracing: new NoOpTracer() }),
      metrics,
    };
  }

  it('runs a registered agent', async () => {
    const { runner } = runnerFor(stubAgent('alpha', succeeds));

    const result = await runner.run('alpha', { prompt: 'hello' }, context());
    expect(result.ok && result.value.content).toBe('ran: hello');
  });

  it('counts an unknown agent and fails', async () => {
    const { runner, metrics } = runnerFor(stubAgent('alpha', succeeds));

    const result = await runner.run('missing', { prompt: 'x' }, context());

    expect(!result.ok && result.error.code).toBe('NOT_FOUND');
    expect(metrics.counterTotal('agent.unknown')).toBe(1);
  });

  it('propagates an agent failure and counts it', async () => {
    const { runner, metrics } = runnerFor(
      stubAgent('alpha', () => Promise.resolve(err(new ValidationError('bad period')))),
    );

    const result = await runner.run('alpha', { prompt: 'x' }, context());

    expect(!result.ok && result.error.message).toBe('bad period');
    expect(metrics.counterTotal('agent.failed')).toBe(1);
  });

  it('converts a thrown agent into a failure rather than an unhandled rejection', async () => {
    // An agent is plugin code; a throw must not take down the runtime hosting it.
    const { runner } = runnerFor(
      stubAgent('alpha', () => {
        throw new Error('agent exploded');
      }),
    );

    const result = await runner.run('alpha', { prompt: 'x' }, context());

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toBe('agent exploded');
  });

  it('logs a warning when an invocation fails', async () => {
    const logger = new InMemoryLogger();
    const { runner } = runnerFor(
      stubAgent('alpha', () => Promise.resolve(err(new ValidationError('nope')))),
    );

    await runner.run('alpha', { prompt: 'x' }, context(logger));

    expect(logger.logs.some((log) => log.level === 'warn')).toBe(true);
  });

  it('records duration and success dimensioned by agent and transport', async () => {
    const { runner, metrics } = runnerFor(stubAgent('alpha', succeeds));

    await runner.run('alpha', { prompt: 'x' }, context());

    expect(metrics.recorded.some((metric) => metric.name === 'agent.duration')).toBe(true);
    expect(
      metrics.recorded.some(
        (metric) =>
          metric.name === 'agent.succeeded' &&
          metric.dimensions['agent'] === 'alpha' &&
          metric.dimensions['transport'] === 'cli',
      ),
    ).toBe(true);
  });
});

describe('AgentCore status mapping', () => {
  function runtimeReturning(error: Error): AgentCoreRuntime {
    const registry = new AgentRegistry();
    registry.register(
      'test' as PluginId,
      stubAgent('alpha', () => Promise.resolve(err(error as never))),
    );

    return new AgentCoreRuntime({
      runner: new LocalAgentRunner({
        registry,
        metrics: new InMemoryMetrics(),
        tracing: new NoOpTracer(),
      }),
      agentId: 'alpha',
      logger: new InMemoryLogger(),
      principal,
    });
  }

  it.each([
    [new ValidationError('bad'), 400],
    [new UnauthorizedError('no'), 403],
    [new InfrastructureError('boom'), 500],
  ])('maps %s to HTTP %s', async (error, status) => {
    const response = await runtimeReturning(error).invoke({ prompt: 'x' });
    expect(response.status).toBe(status);
  });

  it('discloses a client-fault message so the caller can fix it', async () => {
    const response = await runtimeReturning(new ValidationError('period must be closed')).invoke({
      prompt: 'x',
    });

    expect((response.body as { error: string }).error).toBe('period must be closed');
  });

  it('withholds a server-fault message, which may name infrastructure', async () => {
    const response = await runtimeReturning(
      new InfrastructureError('connection to secrets-db-prod refused'),
    ).invoke({ prompt: 'x' });

    expect((response.body as { error: string }).error).toBe('Internal error');
  });

  it('rejects a non-object payload as 400', async () => {
    const response = await runtimeReturning(new ValidationError('x')).invoke('not an object');
    expect(response.status).toBe(400);
  });

  it('rejects an empty prompt as 400', async () => {
    const response = await runtimeReturning(new ValidationError('x')).invoke({ prompt: '' });
    expect(response.status).toBe(400);
  });

  it('accepts sessionId and parameters', async () => {
    const registry = new AgentRegistry();
    let received: AgentInput | undefined;

    registry.register(
      'test' as PluginId,
      stubAgent('alpha', (input) => {
        received = input;
        return Promise.resolve(ok({ content: 'ok', toolsUsed: [] }));
      }),
    );

    const runtime = new AgentCoreRuntime({
      runner: new LocalAgentRunner({
        registry,
        metrics: new InMemoryMetrics(),
        tracing: new NoOpTracer(),
      }),
      agentId: 'alpha',
      logger: new InMemoryLogger(),
      principal,
    });

    await runtime.invoke({ prompt: 'x', sessionId: 's-1', parameters: { days: 7 } });

    expect(received).toMatchObject({ sessionId: 's-1', parameters: { days: 7 } });
  });
});

describe('prompt filesystem loader', () => {
  let directory: string;

  const valid = `---
id: finops.summary
version: 1
description: A loadable prompt
model:
  alias: reasoning
---

Summarise the report.
`;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'cloudpilot-prompts-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('reads Markdown prompt files', async () => {
    await writeFile(join(directory, 'summary.v1.md'), valid);

    const sources = await readPromptSources(directory);
    expect(sources.ok && Object.keys(sources.value)).toEqual(['summary.v1.md']);
  });

  it('recurses into subdirectories', async () => {
    await mkdir(join(directory, 'finops'));
    await writeFile(join(directory, 'finops', 'summary.v1.md'), valid);

    const sources = await readPromptSources(directory);
    expect(sources.ok && Object.keys(sources.value)[0]).toContain('summary.v1.md');
  });

  it('ignores non-Markdown files', async () => {
    await writeFile(join(directory, 'notes.txt'), 'not a prompt');
    await writeFile(join(directory, 'summary.v1.md'), valid);

    const sources = await readPromptSources(directory);
    expect(sources.ok && Object.keys(sources.value)).toHaveLength(1);
  });

  it('builds a registry from a directory', async () => {
    await writeFile(join(directory, 'summary.v1.md'), valid);

    const registry = await loadPromptRegistry(directory);
    expect(registry.ok && registry.value.get('finops.summary', 1).ok).toBe(true);
  });

  it('fails clearly when the directory does not exist', async () => {
    const result = await readPromptSources(join(directory, 'nowhere'));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('INFRASTRUCTURE');
  });

  it('propagates a parse failure with the offending file named', async () => {
    await writeFile(join(directory, 'broken.md'), 'no frontmatter here');

    const registry = await loadPromptRegistry(directory);

    expect(registry.ok).toBe(false);
    expect(!registry.ok && registry.error.context).toMatchObject({ origin: 'broken.md' });
  });

  it('returns an empty map for an empty directory', async () => {
    const sources = await readPromptSources(directory);
    expect(sources.ok && sources.value).toEqual({});
  });
});
