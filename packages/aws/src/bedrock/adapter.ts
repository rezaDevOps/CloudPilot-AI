import type { CloudRequestContext } from '@cloudpilot/cloud';
import type {
  LLMChunk,
  LLMContentBlock,
  LLMPort,
  LLMRequest,
  LLMResponse,
  LLMStopReason,
  PortResult,
} from '@cloudpilot/kernel';
import {
  BudgetExceededError,
  ConfigurationError,
  err,
  ok,
  toCloudPilotError,
} from '@cloudpilot/shared';
import type { JsonValue, ModelAlias, Result } from '@cloudpilot/types';

import type { AwsRequestExecutor, RequestBudget } from '../internal/execute.js';

/**
 * Resolves a logical model alias to a concrete Bedrock model id.
 *
 * The indirection is the entire point of `ModelAlias`. Without it, plugins
 * would carry strings like `anthropic.claude-sonnet-4`, and switching provider
 * or A/B-testing a model would be a code change in every caller rather than a
 * configuration change in one place.
 */
export type ModelResolver = (alias: ModelAlias) => string | undefined;

/** Minimal structural view of the Bedrock Converse API. Never exported. */
export type BedrockConverseFn = (input: ConverseRequest) => Promise<ConverseResponse>;

export type BedrockConverseStreamFn = (
  input: ConverseRequest,
) => Promise<AsyncIterable<ConverseStreamEvent>>;

interface ConverseRequest {
  readonly modelId: string;
  readonly system?: readonly { readonly text: string }[];
  readonly messages: readonly {
    readonly role: string;
    readonly content: readonly Record<string, unknown>[];
  }[];
  readonly inferenceConfig?: {
    readonly temperature?: number;
    readonly maxTokens?: number;
    readonly stopSequences?: readonly string[];
  };
  readonly toolConfig?: {
    readonly tools: readonly Record<string, unknown>[];
  };
}

/** Optional members carry an explicit `| undefined` for exactOptionalPropertyTypes. */
interface ConverseResponse {
  readonly output?:
    | {
        readonly message?:
          | {
              readonly role?: string | undefined;
              // `unknown`, not `Record<string, unknown>`: the SDK models a
              // content block as a tagged union whose members have no index
              // signature. Probing an unknown is both assignable and honest.
              readonly content?: readonly unknown[] | undefined;
            }
          | undefined;
      }
    | undefined;
  readonly stopReason?: string | undefined;
  readonly usage?:
    | {
        readonly inputTokens?: number | undefined;
        readonly outputTokens?: number | undefined;
        readonly cacheReadInputTokens?: number | undefined;
      }
    | undefined;
}

interface ConverseStreamEvent {
  readonly contentBlockDelta?:
    { readonly delta?: { readonly text?: string | undefined } | undefined } | undefined;
  readonly messageStop?: { readonly stopReason?: string | undefined } | undefined;
  readonly metadata?: { readonly usage?: ConverseResponse['usage'] } | undefined;
}

export interface BedrockLLMAdapterOptions {
  readonly executor: AwsRequestExecutor;
  readonly converse: BedrockConverseFn;
  readonly converseStream?: BedrockConverseStreamFn;
  readonly resolveModel: ModelResolver;
  /** Context used when a caller has none — agent loops supply their own. */
  readonly defaultContext: () => CloudRequestContext;
}

/**
 * Amazon Bedrock behind the provider-agnostic `LLMPort`.
 *
 * Because the port lives in `@cloudpilot/kernel` and this adapter is bound at
 * the composition root, `@cloudpilot/agent` never learns Bedrock exists — an
 * Azure OpenAI or Anthropic-direct adapter substitutes with no change above
 * this line.
 */
export class BedrockLLMAdapter implements LLMPort {
  readonly #executor: AwsRequestExecutor;
  readonly #converse: BedrockConverseFn;
  readonly #converseStream: BedrockConverseStreamFn | undefined;
  readonly #resolveModel: ModelResolver;
  readonly #defaultContext: () => CloudRequestContext;

  public constructor(options: BedrockLLMAdapterOptions) {
    this.#executor = options.executor;
    this.#converse = options.converse;
    this.#converseStream = options.converseStream;
    this.#resolveModel = options.resolveModel;
    this.#defaultContext = options.defaultContext;
  }

  public async complete(request: LLMRequest): PortResult<LLMResponse> {
    const prepared = this.#prepare(request);
    if (!prepared.ok) return prepared;

    const context = this.#defaultContext();
    const budget: RequestBudget = { consumed: 0, limit: context.maxRequests ?? 5 };

    const response = await this.#executor.execute<ConverseResponse>({
      service: 'bedrock',
      operation: 'Converse',
      context,
      budget,
      send: () => this.#converse(prepared.value.input),
    });

    if (!response.ok) return response;

    const mapped = toLLMResponse(response.value, prepared.value.modelId);

    // Budgets are enforced after the fact for token limits: the ceiling is only
    // observable once the provider reports usage. Failing here still protects
    // the *next* call in an agent loop, which is where runaway cost accrues.
    const overrun = checkBudget(request, mapped);
    if (overrun !== undefined) return err(overrun);

    return ok(mapped);
  }

  public async *stream(request: LLMRequest): AsyncIterable<LLMChunk> {
    const prepared = this.#prepare(request);
    if (!prepared.ok) return;

    if (this.#converseStream === undefined) {
      // Degrade to a single non-streamed response rather than failing: a caller
      // that asked to stream still wants the answer.
      const complete = await this.complete(request);
      if (complete.ok) yield { kind: 'done', response: complete.value };
      return;
    }

    let events: AsyncIterable<ConverseStreamEvent>;
    try {
      events = await this.#converseStream(prepared.value.input);
    } catch (cause: unknown) {
      void toCloudPilotError(cause);
      return;
    }

    const text: string[] = [];
    let stopReason: LLMStopReason = 'endTurn';
    let usage: ConverseResponse['usage'];

    for await (const event of events) {
      const delta = event.contentBlockDelta?.delta?.text;
      if (delta !== undefined) {
        text.push(delta);
        yield { kind: 'textDelta', text: delta };
      }

      if (event.messageStop?.stopReason !== undefined) {
        stopReason = toStopReason(event.messageStop.stopReason);
      }

      if (event.metadata?.usage !== undefined) usage = event.metadata.usage;
    }

    yield {
      kind: 'done',
      response: {
        content: [{ kind: 'text', text: text.join('') }],
        stopReason,
        usage: {
          inputTokens: usage?.inputTokens ?? 0,
          outputTokens: usage?.outputTokens ?? 0,
          ...(usage?.cacheReadInputTokens === undefined
            ? {}
            : { cachedInputTokens: usage.cacheReadInputTokens }),
        },
        modelUsed: prepared.value.modelId,
      },
    };
  }

  #prepare(
    request: LLMRequest,
  ): Result<{ input: ConverseRequest; modelId: string }, ConfigurationError> {
    const modelId = this.#resolveModel(request.model);
    if (modelId === undefined) {
      return err(
        new ConfigurationError('No model is configured for this alias', {
          context: { alias: request.model },
        }),
      );
    }

    return ok({ modelId, input: toConverseRequest(request, modelId) });
  }
}

function toConverseRequest(request: LLMRequest, modelId: string): ConverseRequest {
  return {
    modelId,
    ...(request.system === undefined ? {} : { system: [{ text: request.system }] }),
    messages: request.messages.map((message) => ({
      role: message.role,
      content: message.content.map(toConverseContent),
    })),
    ...(request.temperature === undefined &&
    request.maxTokens === undefined &&
    request.stopSequences === undefined
      ? {}
      : {
          inferenceConfig: {
            ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
            ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
            ...(request.stopSequences === undefined
              ? {}
              : { stopSequences: request.stopSequences }),
          },
        }),
    ...(request.tools === undefined || request.tools.length === 0
      ? {}
      : {
          toolConfig: {
            tools: request.tools.map((tool) => ({
              toolSpec: {
                name: tool.name,
                description: tool.description,
                inputSchema: { json: tool.inputSchema },
              },
            })),
          },
        }),
  };
}

function toConverseContent(block: LLMContentBlock): Record<string, unknown> {
  switch (block.kind) {
    case 'text':
      return { text: block.text };
    case 'toolUse':
      return { toolUse: { toolUseId: block.id, name: block.name, input: block.input } };
    case 'toolResult':
      return {
        toolResult: {
          toolUseId: block.toolUseId,
          content: [{ text: block.content }],
          status: block.isError ? 'error' : 'success',
        },
      };
  }
}

function toLLMResponse(response: ConverseResponse, modelId: string): LLMResponse {
  const content: LLMContentBlock[] = [];

  for (const block of response.output?.message?.content ?? []) {
    if (typeof block !== 'object' || block === null) continue;
    const record = block as Record<string, unknown>;

    const text = record['text'];
    if (typeof text === 'string') {
      content.push({ kind: 'text', text });
      continue;
    }

    const toolUse = record['toolUse'];
    if (typeof toolUse === 'object' && toolUse !== null) {
      const call = toolUse as Record<string, unknown>;
      content.push({
        kind: 'toolUse',
        id: asString(call['toolUseId']),
        name: asString(call['name']),
        input: asJsonValue(call['input']),
      });
    }
    // Any other block kind (image, audio, reasoning) is dropped rather than
    // guessed at: emitting a half-understood block would be worse than omitting
    // it, and the neutral LLMContentBlock union has no representation for them.
  }

  return {
    content,
    stopReason: toStopReason(response.stopReason),
    usage: {
      inputTokens: response.usage?.inputTokens ?? 0,
      outputTokens: response.usage?.outputTokens ?? 0,
      ...(response.usage?.cacheReadInputTokens === undefined
        ? {}
        : { cachedInputTokens: response.usage.cacheReadInputTokens }),
    },
    modelUsed: modelId,
  };
}

/**
 * Maps Bedrock stop reasons onto the neutral set.
 *
 * Unknown values fall back to `endTurn` rather than throwing: a provider adding
 * a stop reason must not break a running agent.
 */
function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Narrows an SDK-supplied tool input to the JSON-safe type the port declares. */
function asJsonValue(value: unknown): JsonValue {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'object') {
    // Round-tripping guarantees the result is genuinely JSON-safe rather than
    // merely asserted to be.
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  }
  // bigint, symbol, function and undefined have no JSON representation.
  return null;
}

function toStopReason(reason: string | undefined): LLMStopReason {
  switch (reason ?? '') {
    case 'max_tokens':
      return 'maxTokens';
    case 'tool_use':
      return 'toolUse';
    case 'stop_sequence':
      return 'stopSequence';
    case 'content_filtered':
    case 'guardrail_intervened':
      return 'contentFiltered';
    default:
      return 'endTurn';
  }
}

function checkBudget(request: LLMRequest, response: LLMResponse): BudgetExceededError | undefined {
  const maxTokens = request.budget?.maxTokens;
  if (maxTokens === undefined) return undefined;

  const used = response.usage.inputTokens + response.usage.outputTokens;
  if (used <= maxTokens) return undefined;

  return new BudgetExceededError('LLM invocation exceeded its token budget', {
    context: { used, maxTokens, model: response.modelUsed },
  });
}
