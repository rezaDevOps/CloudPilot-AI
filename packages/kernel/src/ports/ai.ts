import type { Brand, JsonSchema, JsonValue, ModelAlias, Namespace } from '@cloudpilot/types';

import type { PortResult } from './common.js';
import { createPortToken, type PortToken } from './token.js';

// ── LLM ─────────────────────────────────────────────────────────────────────

export type LLMRole = 'user' | 'assistant';

export type LLMContentBlock =
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'toolUse';
      readonly id: string;
      readonly name: string;
      readonly input: JsonValue;
    }
  | {
      readonly kind: 'toolResult';
      readonly toolUseId: string;
      readonly content: string;
      readonly isError: boolean;
    };

export interface LLMMessage {
  readonly role: LLMRole;
  readonly content: readonly LLMContentBlock[];
}

export interface LLMToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
}

/** A hard ceiling enforced by the adapter, not a hint. */
export interface InvocationBudget {
  readonly maxTokens?: number;
  readonly maxCostUsd?: string;
}

export interface LLMRequest {
  /**
   * A *logical* model name — `reasoning`, `fast`, `finops.summarizer`.
   *
   * Never a vendor model id. Configuration resolves the alias to a concrete
   * provider and model, which is the mechanism that makes provider agnosticism
   * real: without it, `LLMPort` would abstract the call while
   * `"anthropic.claude-sonnet-4"` string literals leaked through every plugin.
   */
  readonly model: ModelAlias;
  readonly system?: string;
  readonly messages: readonly LLMMessage[];
  /** Tool-calling is part of the contract; omitting it would force plugins onto a vendor SDK. */
  readonly tools?: readonly LLMToolSpec[];
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly stopSequences?: readonly string[];
  readonly responseFormat?:
    { readonly kind: 'text' } | { readonly kind: 'json'; readonly schema: JsonSchema };
  readonly budget?: InvocationBudget;
}

export type LLMStopReason =
  'endTurn' | 'maxTokens' | 'toolUse' | 'stopSequence' | 'contentFiltered';

export interface LLMResponse {
  readonly content: readonly LLMContentBlock[];
  readonly stopReason: LLMStopReason;
  readonly usage: TokenUsage;
  /** The concrete model actually used. For audit and cost attribution only — never branch on it. */
  readonly modelUsed: string;
}

export type LLMChunk =
  | { readonly kind: 'textDelta'; readonly text: string }
  | { readonly kind: 'toolUseDelta'; readonly id: string; readonly partialInput: string }
  | { readonly kind: 'done'; readonly response: LLMResponse };

/** Provider-agnostic language model access. */
export interface LLMPort {
  complete(request: LLMRequest): PortResult<LLMResponse>;
  stream(request: LLMRequest): AsyncIterable<LLMChunk>;
}

// ── Embeddings and vectors ──────────────────────────────────────────────────

export type Vector = readonly number[];

export interface EmbeddingPort {
  /** Dimensionality of the bound model. Exposed because a vector store must be created to match. */
  readonly dimensions: number;
  embed(texts: readonly string[], model?: ModelAlias): PortResult<readonly Vector[]>;
}

export type MetadataFilter = Readonly<Record<string, JsonValue>>;

export interface VectorRecord {
  readonly id: string;
  readonly vector: Vector;
  readonly metadata: MetadataFilter;
}

export interface VectorQuery {
  readonly vector: Vector;
  readonly topK: number;
  /**
   * Pre-filter applied before similarity search.
   *
   * Present from the start because every production vector store requires it
   * and retrofitting it later would break every call site — precisely the churn
   * these ports exist to avoid.
   */
  readonly filter?: MetadataFilter;
  readonly minScore?: number;
}

export interface ScoredMatch {
  readonly id: string;
  readonly score: number;
  readonly metadata: MetadataFilter;
}

export interface VectorStorePort {
  upsert(namespace: Namespace, records: readonly VectorRecord[]): PortResult<void>;
  query(namespace: Namespace, query: VectorQuery): PortResult<readonly ScoredMatch[]>;
  delete(namespace: Namespace, ids: readonly string[]): PortResult<void>;
}

// ── Agent memory ────────────────────────────────────────────────────────────

export type SessionId = Brand<string, 'SessionId'>;

export interface MemoryEntry {
  readonly role: LLMRole;
  readonly content: string;
  readonly metadata?: MetadataFilter;
}

export interface RecallQuery {
  readonly limit: number;
  /** Semantic search text. Absent → return the most recent entries. */
  readonly query?: string;
}

/** Conversational and long-term agent memory. Maps onto AgentCore Memory. */
export interface MemoryPort {
  append(session: SessionId, entry: MemoryEntry): PortResult<void>;
  recall(session: SessionId, query: RecallQuery): PortResult<readonly MemoryEntry[]>;
  forget(session: SessionId): PortResult<void>;
}

export const LLM_PORT: PortToken<LLMPort> = createPortToken(
  'ai.llm',
  'Provider-agnostic language model access',
);

export const EMBEDDING_PORT: PortToken<EmbeddingPort> = createPortToken(
  'ai.embeddings',
  'Text embedding generation',
);

export const VECTOR_STORE_PORT: PortToken<VectorStorePort> = createPortToken(
  'ai.vectors',
  'Vector similarity search',
);

export const MEMORY_PORT: PortToken<MemoryPort> = createPortToken(
  'ai.memory',
  'Agent conversational and long-term memory',
);
