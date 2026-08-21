import { ConfigurationError, err, ok } from '@cloudpilot/shared';
import type { ModelAlias, Namespace } from '@cloudpilot/types';

import type {
  EmbeddingPort,
  LLMChunk,
  LLMPort,
  LLMRequest,
  LLMResponse,
  MemoryEntry,
  MemoryPort,
  RecallQuery,
  ScoredMatch,
  SessionId,
  Vector,
  VectorQuery,
  VectorRecord,
  VectorStorePort,
} from '../../ports/ai.js';
import type { PortResult } from '../../ports/common.js';

/**
 * A scripted `LLMPort`.
 *
 * A **test double**, not an implementation — nothing in the MVP calls a real
 * model through it. Its purpose is to make the FinOps agent testable at
 * Milestone 6 with no provider, no credentials and byte-identical output, so
 * agent-behaviour assertions are about the agent rather than about model
 * sampling.
 */
export class FakeLLM implements LLMPort {
  readonly #responses: LLMResponse[];
  readonly #requests: LLMRequest[] = [];
  #cursor = 0;

  public constructor(responses: readonly LLMResponse[] = []) {
    this.#responses = [...responses];
  }

  /** Every request received, for asserting prompt construction and model choice. */
  public get requests(): readonly LLMRequest[] {
    return this.#requests;
  }

  public enqueue(response: LLMResponse): void {
    this.#responses.push(response);
  }

  public complete(request: LLMRequest): PortResult<LLMResponse> {
    this.#requests.push(request);

    const response = this.#responses[this.#cursor];
    if (response === undefined) {
      // Failing loudly beats returning a canned string: a test that exhausts
      // the script is asserting against fiction.
      return Promise.resolve(
        err(
          new ConfigurationError('FakeLLM has no scripted response remaining', {
            context: { requested: this.#cursor + 1, scripted: this.#responses.length },
          }),
        ),
      );
    }

    this.#cursor += 1;
    return Promise.resolve(ok(response));
  }

  public async *stream(request: LLMRequest): AsyncIterable<LLMChunk> {
    const result = await this.complete(request);
    if (!result.ok) return;

    for (const block of result.value.content) {
      if (block.kind === 'text') {
        yield { kind: 'textDelta', text: block.text };
      }
    }
    yield { kind: 'done', response: result.value };
  }

  public reset(): void {
    this.#cursor = 0;
    this.#requests.length = 0;
  }
}

/** Builds a plain text response, the common case in fixtures. */
export function textResponse(text: string, modelUsed = 'fake-model'): LLMResponse {
  return {
    content: [{ kind: 'text', text }],
    stopReason: 'endTurn',
    usage: { inputTokens: 0, outputTokens: 0 },
    modelUsed,
  };
}

/**
 * Deterministic pseudo-embeddings.
 *
 * Values derive from a hash of the input, so identical text always yields an
 * identical vector and similarity comparisons are reproducible. It carries no
 * semantic meaning and must never be used for real retrieval.
 */
export class FakeEmbedding implements EmbeddingPort {
  public readonly dimensions: number;

  public constructor(dimensions = 8) {
    this.dimensions = dimensions;
  }

  public embed(texts: readonly string[], _model?: ModelAlias): PortResult<readonly Vector[]> {
    return Promise.resolve(ok(texts.map((text) => this.#hashToVector(text))));
  }

  #hashToVector(text: string): Vector {
    const vector = new Array<number>(this.dimensions).fill(0);
    for (let i = 0; i < text.length; i += 1) {
      const index = i % this.dimensions;
      vector[index] = ((vector[index] ?? 0) + text.charCodeAt(i)) % 1_000;
    }

    const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    return magnitude === 0 ? vector : vector.map((value) => value / magnitude);
  }
}

/**
 * Brute-force cosine similarity over an in-memory map.
 *
 * O(n) per query and entirely unsuitable for production, which is the point:
 * it makes RAG code paths exercisable now without provisioning OpenSearch, and
 * the conformance suite guarantees a real store behaves identically.
 */
export class InMemoryVectorStore implements VectorStorePort {
  readonly #namespaces = new Map<string, Map<string, VectorRecord>>();

  public upsert(namespace: Namespace, records: readonly VectorRecord[]): PortResult<void> {
    const store = this.#namespaces.get(namespace) ?? new Map<string, VectorRecord>();
    for (const record of records) store.set(record.id, record);
    this.#namespaces.set(namespace, store);
    return Promise.resolve(ok(undefined));
  }

  public query(namespace: Namespace, query: VectorQuery): PortResult<readonly ScoredMatch[]> {
    const store = this.#namespaces.get(namespace);
    if (store === undefined) return Promise.resolve(ok([]));

    const matches = [...store.values()]
      // Pre-filter before scoring, matching how real vector stores apply
      // metadata filters — filtering afterwards would change which top-K
      // results come back.
      .filter((record) => matchesFilter(record, query.filter))
      .map((record) => ({
        id: record.id,
        score: cosineSimilarity(record.vector, query.vector),
        metadata: record.metadata,
      }))
      .filter((match) => query.minScore === undefined || match.score >= query.minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, query.topK);

    return Promise.resolve(ok(matches));
  }

  public delete(namespace: Namespace, ids: readonly string[]): PortResult<void> {
    const store = this.#namespaces.get(namespace);
    if (store !== undefined) {
      for (const id of ids) store.delete(id);
    }
    return Promise.resolve(ok(undefined));
  }

  public clear(): void {
    this.#namespaces.clear();
  }
}

function matchesFilter(record: VectorRecord, filter: VectorQuery['filter']): boolean {
  if (filter === undefined) return true;
  return Object.entries(filter).every(([key, value]) => record.metadata[key] === value);
}

function cosineSimilarity(left: Vector, right: Vector): number {
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;

  for (let i = 0; i < length; i += 1) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    dot += a * b;
    leftMagnitude += a * a;
    rightMagnitude += b * b;
  }

  const denominator = Math.sqrt(leftMagnitude) * Math.sqrt(rightMagnitude);
  return denominator === 0 ? 0 : dot / denominator;
}

/**
 * Session-scoped conversational memory.
 *
 * `recall` without a query returns the most recent entries; with one, it does a
 * substring match. A real adapter (AgentCore Memory) does semantic retrieval,
 * but the contract — most-relevant-first, bounded by `limit` — is the same.
 */
export class InMemoryAgentMemory implements MemoryPort {
  readonly #sessions = new Map<string, MemoryEntry[]>();

  public append(session: SessionId, entry: MemoryEntry): PortResult<void> {
    const entries = this.#sessions.get(session) ?? [];
    entries.push(entry);
    this.#sessions.set(session, entries);
    return Promise.resolve(ok(undefined));
  }

  public recall(session: SessionId, query: RecallQuery): PortResult<readonly MemoryEntry[]> {
    const entries = this.#sessions.get(session) ?? [];

    if (query.query === undefined) {
      return Promise.resolve(ok(entries.slice(-query.limit)));
    }

    const needle = query.query.toLowerCase();
    return Promise.resolve(
      ok(
        entries.filter((entry) => entry.content.toLowerCase().includes(needle)).slice(-query.limit),
      ),
    );
  }

  public forget(session: SessionId): PortResult<void> {
    this.#sessions.delete(session);
    return Promise.resolve(ok(undefined));
  }

  public clear(): void {
    this.#sessions.clear();
  }
}
