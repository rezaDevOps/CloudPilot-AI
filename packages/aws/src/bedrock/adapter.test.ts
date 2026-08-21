import type { CloudRequestContext } from '@cloudpilot/cloud';
import {
  InMemoryLogger,
  InMemoryMetrics,
  NoOpTracer,
  type LLMChunk,
  type LLMRequest,
} from '@cloudpilot/kernel';
import type { CorrelationId, ModelAlias } from '@cloudpilot/types';
import { describe, expect, it, vi } from 'vitest';

import { AwsRequestExecutor } from '../internal/execute.js';
import { BedrockLLMAdapter, type ModelResolver } from './adapter.js';

const MODELS: Readonly<Record<string, string>> = {
  reasoning: 'anthropic.claude-sonnet-4',
  fast: 'anthropic.claude-haiku-4-5',
};

const resolveModel: ModelResolver = (alias) => MODELS[alias];

function context(): CloudRequestContext {
  return { correlationId: 'corr-1' as CorrelationId };
}

function createAdapter(
  converse: ReturnType<typeof vi.fn>,
  converseStream?: ReturnType<typeof vi.fn>,
): BedrockLLMAdapter {
  const executor = new AwsRequestExecutor({
    logger: new InMemoryLogger(),
    metrics: new InMemoryMetrics(),
    tracing: new NoOpTracer(),
    region: 'eu-west-1',
    sleep: () => Promise.resolve(),
    random: () => 0.5,
    ratePerSecond: 1000,
    burst: 1000,
  });

  return new BedrockLLMAdapter({
    executor,
    converse: converse as never,
    ...(converseStream === undefined ? {} : { converseStream: converseStream as never }),
    resolveModel,
    defaultContext: context,
  });
}

function request(overrides: Partial<LLMRequest> = {}): LLMRequest {
  return {
    model: 'reasoning' as ModelAlias,
    messages: [{ role: 'user', content: [{ kind: 'text', text: 'summarize the report' }] }],
    ...overrides,
  };
}

function textReply(text: string, usage = { inputTokens: 10, outputTokens: 20 }): unknown {
  return {
    output: { message: { role: 'assistant', content: [{ text }] } },
    stopReason: 'end_turn',
    usage,
  };
}

describe('model alias resolution', () => {
  it('resolves a logical alias to a concrete Bedrock model id', async () => {
    const converse = vi.fn().mockResolvedValue(textReply('done'));
    await createAdapter(converse).complete(request({ model: 'fast' as ModelAlias }));

    expect(converse.mock.calls[0]?.[0]).toMatchObject({
      modelId: 'anthropic.claude-haiku-4-5',
    });
  });

  it('fails clearly when an alias is not configured', async () => {
    // Better a configuration error at the call than an opaque Bedrock rejection
    // naming a model the caller never chose.
    const converse = vi.fn();
    const result = await createAdapter(converse).complete(
      request({ model: 'nonexistent' as ModelAlias }),
    );

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('CONFIGURATION');
    expect(converse).not.toHaveBeenCalled();
  });

  it('reports the concrete model used, for cost attribution', async () => {
    const converse = vi.fn().mockResolvedValue(textReply('done'));
    const result = await createAdapter(converse).complete(request());

    expect(result.ok && result.value.modelUsed).toBe('anthropic.claude-sonnet-4');
  });
});

describe('request translation', () => {
  it('maps the system prompt into Bedrock shape', async () => {
    const converse = vi.fn().mockResolvedValue(textReply('ok'));
    await createAdapter(converse).complete(request({ system: 'You are a FinOps analyst' }));

    expect(converse.mock.calls[0]?.[0]).toMatchObject({
      system: [{ text: 'You are a FinOps analyst' }],
    });
  });

  it('omits inferenceConfig entirely when no tuning was requested', async () => {
    const converse = vi.fn().mockResolvedValue(textReply('ok'));
    await createAdapter(converse).complete(request());

    expect(converse.mock.calls[0]?.[0]).not.toHaveProperty('inferenceConfig');
  });

  it('passes temperature, maxTokens and stop sequences', async () => {
    const converse = vi.fn().mockResolvedValue(textReply('ok'));
    await createAdapter(converse).complete(
      request({ temperature: 0.2, maxTokens: 2000, stopSequences: ['END'] }),
    );

    expect(converse.mock.calls[0]?.[0]).toMatchObject({
      inferenceConfig: { temperature: 0.2, maxTokens: 2000, stopSequences: ['END'] },
    });
  });

  it('translates tool specifications', async () => {
    const converse = vi.fn().mockResolvedValue(textReply('ok'));
    await createAdapter(converse).complete(
      request({
        tools: [
          {
            name: 'get_cost',
            description: 'Fetch cost data',
            inputSchema: { type: 'object' },
          },
        ],
      }),
    );

    expect(converse.mock.calls[0]?.[0]).toMatchObject({
      toolConfig: {
        tools: [
          {
            toolSpec: {
              name: 'get_cost',
              description: 'Fetch cost data',
              inputSchema: { json: { type: 'object' } },
            },
          },
        ],
      },
    });
  });

  it('translates a tool result message back to Bedrock', async () => {
    const converse = vi.fn().mockResolvedValue(textReply('ok'));
    await createAdapter(converse).complete(
      request({
        messages: [
          {
            role: 'user',
            content: [
              { kind: 'toolResult', toolUseId: 't-1', content: '{"total":42}', isError: false },
            ],
          },
        ],
      }),
    );

    const message = (converse.mock.calls[0]?.[0] as { messages: { content: unknown[] }[] })
      .messages[0];
    expect(message?.content[0]).toMatchObject({
      toolResult: { toolUseId: 't-1', status: 'success' },
    });
  });
});

describe('response translation', () => {
  it('maps text content', async () => {
    const converse = vi.fn().mockResolvedValue(textReply('Your biggest spend is EC2.'));
    const result = await createAdapter(converse).complete(request());

    expect(result.ok && result.value.content[0]).toEqual({
      kind: 'text',
      text: 'Your biggest spend is EC2.',
    });
  });

  it('maps a tool-use block', async () => {
    const converse = vi.fn().mockResolvedValue({
      output: {
        message: {
          content: [{ toolUse: { toolUseId: 't-1', name: 'get_cost', input: { days: 7 } } }],
        },
      },
      stopReason: 'tool_use',
      usage: { inputTokens: 5, outputTokens: 3 },
    });

    const result = await createAdapter(converse).complete(request());

    expect(result.ok && result.value.content[0]).toEqual({
      kind: 'toolUse',
      id: 't-1',
      name: 'get_cost',
      input: { days: 7 },
    });
    expect(result.ok && result.value.stopReason).toBe('toolUse');
  });

  it.each([
    ['end_turn', 'endTurn'],
    ['max_tokens', 'maxTokens'],
    ['tool_use', 'toolUse'],
    ['stop_sequence', 'stopSequence'],
    ['guardrail_intervened', 'contentFiltered'],
  ])('maps stop reason %s to %s', async (bedrock, neutral) => {
    const converse = vi.fn().mockResolvedValue({
      output: { message: { content: [{ text: 'x' }] } },
      stopReason: bedrock,
      usage: { inputTokens: 1, outputTokens: 1 },
    });

    const result = await createAdapter(converse).complete(request());
    expect(result.ok && result.value.stopReason).toBe(neutral);
  });

  it('falls back to endTurn for an unrecognised stop reason', async () => {
    // A provider adding a stop reason must not break a running agent.
    const converse = vi.fn().mockResolvedValue({
      output: { message: { content: [{ text: 'x' }] } },
      stopReason: 'some_future_reason',
      usage: { inputTokens: 1, outputTokens: 1 },
    });

    const result = await createAdapter(converse).complete(request());
    expect(result.ok && result.value.stopReason).toBe('endTurn');
  });

  it('reports token usage, including cache reads', async () => {
    const converse = vi
      .fn()
      .mockResolvedValue(
        textReply('x', { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 80 } as never),
      );

    const result = await createAdapter(converse).complete(request());

    expect(result.ok && result.value.usage).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: 80,
    });
  });

  it('drops block kinds the neutral union cannot represent', async () => {
    // Emitting a half-understood block is worse than omitting it.
    const converse = vi.fn().mockResolvedValue({
      output: { message: { content: [{ image: { format: 'png' } }, { text: 'caption' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 },
    });

    const result = await createAdapter(converse).complete(request());

    expect(result.ok && result.value.content).toHaveLength(1);
    expect(result.ok && result.value.content[0]).toEqual({ kind: 'text', text: 'caption' });
  });
});

describe('budget enforcement', () => {
  it('fails when the response exceeds the token budget', async () => {
    const converse = vi
      .fn()
      .mockResolvedValue(textReply('x', { inputTokens: 900, outputTokens: 900 }));

    const result = await createAdapter(converse).complete(request({ budget: { maxTokens: 1000 } }));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('BUDGET_EXCEEDED');
  });

  it('permits a response inside the budget', async () => {
    const converse = vi
      .fn()
      .mockResolvedValue(textReply('x', { inputTokens: 100, outputTokens: 100 }));

    const result = await createAdapter(converse).complete(request({ budget: { maxTokens: 1000 } }));

    expect(result.ok).toBe(true);
  });
});

describe('failures', () => {
  it('returns a translated error, never the SDK object', async () => {
    const original = Object.assign(new Error('slow'), {
      name: 'ThrottlingException',
      $metadata: {},
    });
    const converse = vi.fn().mockRejectedValue(original);

    const result = await createAdapter(converse).complete(request());

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('RATE_LIMITED');
    expect(!result.ok && result.error.cause).not.toBe(original);
  });

  it('retries a throttled invocation', async () => {
    const converse = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('slow'), { name: 'ThrottlingException', $metadata: {} }),
      )
      .mockResolvedValueOnce(textReply('recovered'));

    const result = await createAdapter(converse).complete(request());

    expect(result.ok).toBe(true);
    expect(converse).toHaveBeenCalledTimes(2);
  });
});

describe('streaming', () => {
  async function collect(chunks: AsyncIterable<LLMChunk>): Promise<LLMChunk[]> {
    const collected: LLMChunk[] = [];
    for await (const chunk of chunks) collected.push(chunk);
    return collected;
  }

  it('emits text deltas then a final done chunk', async () => {
    const converseStream = vi.fn().mockResolvedValue(
      // eslint-disable-next-line @typescript-eslint/require-await -- a scripted stream has nothing to await
      (async function* () {
        yield { contentBlockDelta: { delta: { text: 'Hello' } } };
        yield { contentBlockDelta: { delta: { text: ' world' } } };
        yield { messageStop: { stopReason: 'end_turn' } };
        yield { metadata: { usage: { inputTokens: 5, outputTokens: 2 } } };
      })(),
    );

    const chunks = await collect(createAdapter(vi.fn(), converseStream).stream(request()));

    expect(chunks[0]).toEqual({ kind: 'textDelta', text: 'Hello' });
    expect(chunks[1]).toEqual({ kind: 'textDelta', text: ' world' });

    const final = chunks.at(-1);
    expect(final?.kind).toBe('done');
    if (final?.kind === 'done') {
      expect(final.response.content[0]).toEqual({ kind: 'text', text: 'Hello world' });
      expect(final.response.usage.outputTokens).toBe(2);
    }
  });

  it('degrades to a single response when streaming is unavailable', async () => {
    // A caller that asked to stream still wants the answer.
    const converse = vi.fn().mockResolvedValue(textReply('complete answer'));
    const chunks = await collect(createAdapter(converse).stream(request()));

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.kind).toBe('done');
  });

  it('yields nothing when the alias cannot be resolved', async () => {
    const chunks = await collect(
      createAdapter(vi.fn()).stream(request({ model: 'nonexistent' as ModelAlias })),
    );

    expect(chunks).toHaveLength(0);
  });
});
