import {
  FakeLLM,
  InMemoryLogger,
  InMemoryToolClient,
  textResponse,
  type LLMResponse,
  type OperationContext,
  type Principal,
} from '@cloudpilot/kernel';
import type { ModelAlias } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import { parsePrompt } from '../prompts/parser.js';
import type { Prompt } from '../prompts/prompt.js';
import { LlmAgent } from './llm-agent.js';

const principal: Principal = { id: 'tester', type: 'user', roles: [] };

function context(logger = new InMemoryLogger()): OperationContext {
  return { principal, correlationId: 'c-1' as never, logger, transport: 'cli' };
}

function systemPrompt(body = 'You are helpful.'): Prompt {
  const parsed = parsePrompt(`---
id: test.system
version: 1
description: Test system prompt
model:
  alias: reasoning
  temperature: 0
---

## System
${body}

## User
Proceed.
`);
  if (!parsed.ok) throw new Error('prompt fixture is invalid');
  return parsed.value;
}

function toolUseResponse(name: string, input: unknown, id = 't-1'): LLMResponse {
  return {
    content: [{ kind: 'toolUse', id, name, input: input as never }],
    stopReason: 'toolUse',
    usage: { inputTokens: 10, outputTokens: 5 },
    modelUsed: 'fake',
  };
}

function createAgent(options: {
  responses: readonly LLMResponse[];
  tools?: InMemoryToolClient;
  maxIterations?: number;
  allowedTools?: readonly string[];
}): { agent: LlmAgent; llm: FakeLLM; tools: InMemoryToolClient } {
  const llm = new FakeLLM(options.responses);
  const tools = options.tools ?? new InMemoryToolClient();

  const agent = new LlmAgent({
    id: 'analyst',
    name: 'Analyst',
    description: 'Analyses cost data',
    capabilities: ['analysis'],
    llm,
    tools,
    systemPrompt: systemPrompt(),
    model: 'reasoning' as ModelAlias,
    ...(options.maxIterations === undefined ? {} : { maxIterations: options.maxIterations }),
    ...(options.allowedTools === undefined ? {} : { allowedTools: options.allowedTools }),
  });

  return { agent, llm, tools };
}

describe('single-turn invocation', () => {
  it('returns the model response when no tools are requested', async () => {
    const { agent } = createAgent({ responses: [textResponse('spend was $120')] });

    const result = await agent.invoke({ prompt: 'what did we spend?' }, context());

    expect(result.ok && result.value.content).toBe('spend was $120');
    expect(result.ok && result.value.toolsUsed).toEqual([]);
  });

  it('sends the rendered system prompt', async () => {
    const { agent, llm } = createAgent({ responses: [textResponse('ok')] });

    await agent.invoke({ prompt: 'x' }, context());

    expect(llm.requests[0]?.system).toBe('You are helpful.');
  });

  it('sends the configured model alias, never a vendor id', async () => {
    const { agent, llm } = createAgent({ responses: [textResponse('ok')] });

    await agent.invoke({ prompt: 'x' }, context());

    expect(llm.requests[0]?.model).toBe('reasoning');
  });

  it('applies the temperature the prompt was authored with', async () => {
    const { agent, llm } = createAgent({ responses: [textResponse('ok')] });

    await agent.invoke({ prompt: 'x' }, context());

    expect(llm.requests[0]?.temperature).toBe(0);
  });

  it('fails when the prompt cannot be rendered', async () => {
    const parsed = parsePrompt(`---
id: test.bad
version: 1
description: Declares nothing but references a variable
model:
  alias: reasoning
---

Analyse {{undeclared}}.
`);
    if (!parsed.ok) throw new Error('fixture invalid');

    const agent = new LlmAgent({
      id: 'a',
      name: 'A',
      description: 'd',
      capabilities: [],
      llm: new FakeLLM([textResponse('never reached')]),
      tools: new InMemoryToolClient(),
      systemPrompt: parsed.value,
      model: 'reasoning' as ModelAlias,
    });

    const result = await agent.invoke({ prompt: 'x' }, context());
    expect(result.ok).toBe(false);
  });

  it('propagates a model failure', async () => {
    // FakeLLM with no scripted response fails rather than inventing one.
    const { agent } = createAgent({ responses: [] });

    const result = await agent.invoke({ prompt: 'x' }, context());
    expect(result.ok).toBe(false);
  });
});

describe('tool-calling loop', () => {
  function toolsWith(name: string, content: string, isError = false): InMemoryToolClient {
    return new InMemoryToolClient([
      {
        descriptor: {
          name,
          description: `The ${name} tool`,
          inputSchema: { type: 'object', properties: {} },
          readOnly: true,
        },
        handle: () => ({ content, isError }),
      },
    ]);
  }

  it('advertises available tools to the model', async () => {
    const { agent, llm } = createAgent({
      responses: [textResponse('done')],
      tools: toolsWith('get_cost', '{"total":120}'),
    });

    await agent.invoke({ prompt: 'x' }, context());

    expect(llm.requests[0]?.tools?.map((tool) => tool.name)).toEqual(['get_cost']);
  });

  it('executes a requested tool and feeds the result back', async () => {
    const { agent, llm, tools } = createAgent({
      responses: [toolUseResponse('get_cost', { days: 7 }), textResponse('spend was $120')],
      tools: toolsWith('get_cost', '{"total":120}'),
    });

    const result = await agent.invoke({ prompt: 'what did we spend?' }, context());

    expect(tools.calls).toEqual([{ name: 'get_cost', input: { days: 7 } }]);
    expect(result.ok && result.value.content).toBe('spend was $120');
    expect(result.ok && result.value.toolsUsed).toEqual(['get_cost']);

    // The second turn carries the tool result back to the model. Asserted
    // structurally rather than on a stringified blob, whose escaping would make
    // the expectation depend on serialization rather than on the contract.
    const toolResults = llm.requests[1]?.messages
      .flatMap((message) => message.content)
      .filter((block) => block.kind === 'toolResult');

    expect(toolResults).toEqual([
      { kind: 'toolResult', toolUseId: 't-1', content: '{"total":120}', isError: false },
    ]);
  });

  it('feeds a tool error back rather than aborting', async () => {
    // The model can often recover by choosing a different tool; aborting would
    // deny it the chance.
    const { agent, llm } = createAgent({
      responses: [toolUseResponse('get_cost', {}), textResponse('I could not retrieve costs')],
      tools: toolsWith('get_cost', 'no data for that period', true),
    });

    const result = await agent.invoke({ prompt: 'x' }, context());

    expect(result.ok).toBe(true);

    const toolResults = llm.requests[1]?.messages
      .flatMap((message) => message.content)
      .filter((block) => block.kind === 'toolResult');

    expect(toolResults).toEqual([
      { kind: 'toolResult', toolUseId: 't-1', content: 'no data for that period', isError: true },
    ]);
  });

  it('feeds an unreachable tool back as a tool error', async () => {
    const { agent, llm } = createAgent({
      responses: [toolUseResponse('missing_tool', {}), textResponse('recovered')],
    });

    const result = await agent.invoke({ prompt: 'x' }, context());

    expect(result.ok && result.value.content).toBe('recovered');

    const toolResults = llm.requests[1]?.messages
      .flatMap((message) => message.content)
      .filter((block) => block.kind === 'toolResult');

    expect(toolResults?.[0]).toMatchObject({ kind: 'toolResult', isError: true });
  });

  it('restricts the agent to its allowed tools', async () => {
    const tools = new InMemoryToolClient([
      {
        descriptor: { name: 'safe', description: 'safe', inputSchema: {}, readOnly: true },
        handle: () => ({ content: 'ok', isError: false }),
      },
      {
        descriptor: {
          name: 'dangerous',
          description: 'dangerous',
          inputSchema: {},
          readOnly: false,
        },
        handle: () => ({ content: 'ok', isError: false }),
      },
    ]);

    const { agent, llm } = createAgent({
      responses: [textResponse('done')],
      tools,
      allowedTools: ['safe'],
    });

    await agent.invoke({ prompt: 'x' }, context());

    expect(llm.requests[0]?.tools?.map((tool) => tool.name)).toEqual(['safe']);
  });

  it('records every tool used, in order', async () => {
    const tools = new InMemoryToolClient([
      {
        descriptor: { name: 'first', description: 'f', inputSchema: {}, readOnly: true },
        handle: () => ({ content: '1', isError: false }),
      },
      {
        descriptor: { name: 'second', description: 's', inputSchema: {}, readOnly: true },
        handle: () => ({ content: '2', isError: false }),
      },
    ]);

    const { agent } = createAgent({
      responses: [
        toolUseResponse('first', {}, 't-1'),
        toolUseResponse('second', {}, 't-2'),
        textResponse('done'),
      ],
      tools,
    });

    const result = await agent.invoke({ prompt: 'x' }, context());
    expect(result.ok && result.value.toolsUsed).toEqual(['first', 'second']);
  });

  it('logs each tool call for the audit trail', async () => {
    const logger = new InMemoryLogger();
    const { agent } = createAgent({
      responses: [toolUseResponse('get_cost', {}), textResponse('done')],
      tools: toolsWith('get_cost', '{}'),
    });

    await agent.invoke({ prompt: 'x' }, context(logger));

    expect(logger.logs.some((log) => log.fields['tool'] === 'get_cost')).toBe(true);
  });
});

describe('iteration budget', () => {
  it('fails rather than returning an incomplete reasoning chain', async () => {
    // Returning whatever the model last said would present a partial chain as
    // a conclusion — worse than an explicit failure.
    const { agent } = createAgent({
      responses: [
        toolUseResponse('loop', {}, 't-1'),
        toolUseResponse('loop', {}, 't-2'),
        toolUseResponse('loop', {}, 't-3'),
      ],
      tools: new InMemoryToolClient([
        {
          descriptor: { name: 'loop', description: 'l', inputSchema: {}, readOnly: true },
          handle: () => ({ content: 'again', isError: false }),
        },
      ]),
      maxIterations: 3,
    });

    const result = await agent.invoke({ prompt: 'x' }, context());

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('BUDGET_EXCEEDED');
  });

  it('reports which tools ran before the budget was exhausted', async () => {
    const { agent } = createAgent({
      responses: [toolUseResponse('loop', {}, 't-1'), toolUseResponse('loop', {}, 't-2')],
      tools: new InMemoryToolClient([
        {
          descriptor: { name: 'loop', description: 'l', inputSchema: {}, readOnly: true },
          handle: () => ({ content: 'again', isError: false }),
        },
      ]),
      maxIterations: 2,
    });

    const result = await agent.invoke({ prompt: 'x' }, context());

    expect(!result.ok && result.error.context).toMatchObject({
      agent: 'analyst',
      maxIterations: 2,
    });
  });

  it('stops as soon as the model concludes, well inside the budget', async () => {
    const { agent, llm } = createAgent({
      responses: [textResponse('done immediately')],
      maxIterations: 8,
    });

    await agent.invoke({ prompt: 'x' }, context());

    expect(llm.requests).toHaveLength(1);
  });
});
