# CloudPilot AI — Port Catalogue

> **Status:** Approved (Milestone 0 complete)
> Companion to [`./README.md`](./README.md) and [`./plugins.md`](./plugins.md)

---

## 1. Rule: `packages/kernel` owns every port. Everything else is an adapter.

This is a **refinement of the previous design**, forced by the new ports and worth stating
explicitly because it simplifies the whole platform:

| Before                                                   | Now                                                        |
| -------------------------------------------------------- | ---------------------------------------------------------- |
| `LoggerPort` / `MetricsPort` lived in `packages/logging` | → `kernel`; `logging` becomes a pure pino/OTel **adapter** |
| `SecretProvider` lived in `packages/config`              | → `kernel` as `SecretsPort`; `config` **consumes** it      |
| Bedrock reached directly from `packages/agent`           | → `LLMPort`; `packages/aws` supplies the adapter           |

The resulting invariant is crisp and mechanically checkable:

> **`packages/kernel` contains interfaces and in-memory adapters only. It imports no SDK, no
> cloud provider, and no framework.**

Every port returns `Result<T>` — failures are values, never thrown exceptions. Every port is
namespaced per plugin, so one capability cannot read another's state at runtime.

---

## 2. Catalogue

```
packages/kernel/src/ports/
├── ai/              LLMPort · EmbeddingPort · VectorStorePort · MemoryPort
├── data/            StoragePort · CachePort
├── messaging/       EventBusPort · NotificationPort
├── scheduling/      SchedulerPort
├── security/        SecretsPort · AuthorizationPort · PolicyPort · AuditPort
├── observability/   LoggerPort · MetricsPort · TracingPort
└── platform/        ClockPort · FeatureFlagPort · IdGeneratorPort
```

| Port                | Milestone 2 default                        | Production path                                 |
| ------------------- | ------------------------------------------ | ----------------------------------------------- |
| `LLMPort`           | `FakeLLM` (fixture-driven, test only)      | Bedrock · Anthropic · OpenAI · Gemini · local   |
| `EmbeddingPort`     | contract only                              | Bedrock Titan/Cohere · OpenAI                   |
| `VectorStorePort`   | `InMemoryVectorStore` (brute-force cosine) | OpenSearch Serverless · pgvector · S3 Vectors   |
| `MemoryPort`        | `InMemoryAgentMemory`                      | **AgentCore Memory**                            |
| `StoragePort`       | `InMemoryStorage`                          | S3 · DynamoDB                                   |
| `CachePort`         | `InMemoryCache` (TTL + LRU)                | DynamoDB TTL · ElastiCache                      |
| `EventBusPort`      | `InProcessEventBus`                        | EventBridge · SNS+SQS                           |
| `NotificationPort`  | `ConsoleNotifier`                          | SES · SNS · Slack · Teams                       |
| `SchedulerPort`     | `InMemoryScheduler`                        | EventBridge Scheduler                           |
| `SecretsPort`       | `EnvSecrets`                               | SSM Parameter Store · Secrets Manager           |
| `AuthorizationPort` | `DenyAllAuthorization` ⚠                   | Cedar · Amazon Verified Permissions · OPA       |
| `PolicyPort`        | `DenyAllPolicy` ⚠                          | **AgentCore Policy** · Bedrock Guardrails · OPA |
| `AuditPort`         | `InMemoryAuditSink`                        | CloudTrail Lake · S3 Object Lock                |
| `LoggerPort`        | pino adapter (real)                        | + CloudWatch Logs                               |
| `MetricsPort`       | `InMemoryMetrics` (assertable in tests)    | EMF · CloudWatch                                |
| `TracingPort`       | `NoOpTracer`                               | OTel/ADOT → X-Ray                               |
| `ClockPort`         | `SystemClock` / `FixedClock`               | —                                               |
| `FeatureFlagPort`   | `StaticFlags` (from config)                | AWS AppConfig · LaunchDarkly                    |
| `IdGeneratorPort`   | `UuidV7Generator` (real)                   | —                                               |

⚠ **`AuthorizationPort` and `PolicyPort` default to deny, not allow.** Permissive stubs are
available _only_ when `NODE_ENV !== 'production'` **and** explicitly enabled by config. A
security port that fails open is worse than no port at all — the whole system would ship
looking secure while enforcing nothing.

---

## 3. AI Ports — The Provider-Agnosticism Mechanism

### `LLMPort`

```ts
export interface LLMPort {
  complete(req: LLMRequest): Promise<Result<LLMResponse>>;
  stream(req: LLMRequest): AsyncIterable<Result<LLMChunk>>;
}

export interface LLMRequest {
  readonly model: ModelAlias; // ◄── logical, never a vendor model id
  readonly system?: string;
  readonly messages: readonly LLMMessage[];
  readonly tools?: readonly LLMToolSpec[];
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly responseFormat?: { kind: 'text' } | { kind: 'json'; schema: JsonSchema };
  readonly budget?: InvocationBudget; // token + cost ceiling
}

export interface LLMResponse {
  readonly content: readonly LLMContentBlock[]; // text | tool_use
  readonly stopReason: 'end_turn' | 'max_tokens' | 'tool_use' | 'stop_sequence';
  readonly usage: TokenUsage; // input/output/cached tokens
  readonly modelUsed: string; // concrete id, for audit only
}
```

**The single most important detail is `ModelAlias`.** Plugins never name a vendor model.
They request a _logical_ model; configuration resolves it:

```jsonc
// config — swapping providers is a deployment change, never a code change
{
  "models": {
    "reasoning": { "provider": "bedrock", "model": "anthropic.claude-sonnet-4" },
    "fast": { "provider": "bedrock", "model": "anthropic.claude-haiku-4-5" },
    "finops.summarizer": { "alias": "reasoning" },
  },
}
```

Without aliasing, "provider agnostic" is a fiction — `LLMPort` would abstract the _call_ while
`"anthropic.claude-sonnet-4"` string literals leaked through every plugin. The alias layer is
what makes multi-model and A/B model testing possible later with **zero** plugin changes.

Tool-calling is part of the contract deliberately. An agent framework that can't express tool
use through the port would force plugins back onto a vendor SDK.

### `EmbeddingPort` and `VectorStorePort` — RAG-ready, unimplemented

```ts
export interface EmbeddingPort {
  readonly dimensions: number;
  embed(texts: readonly string[], model?: ModelAlias): Promise<Result<readonly Vector[]>>;
}

export interface VectorStorePort {
  upsert(ns: Namespace, records: readonly VectorRecord[]): Promise<Result<void>>;
  query(ns: Namespace, q: VectorQuery): Promise<Result<readonly ScoredMatch[]>>;
  delete(ns: Namespace, ids: readonly string[]): Promise<Result<void>>;
}

export interface VectorQuery {
  readonly vector: Vector;
  readonly topK: number;
  readonly filter?: MetadataFilter; // pre-filtering is required by every real vector DB
  readonly minScore?: number;
}
```

`filter` and `dimensions` exist now specifically because retrofitting them later is a
breaking change to every call site — the exact architectural churn this requirement exists
to prevent.

---

## 4. Security Ports — Why `Authorization` and `Policy` Are Separate

They are frequently conflated. They answer different questions, at different times, with
different failure modes:

|          | `AuthorizationPort`                         | `PolicyPort`                                       |
| -------- | ------------------------------------------- | -------------------------------------------------- |
| Question | _May this principal invoke this operation?_ | _May this action proceed, given runtime context?_  |
| Subject  | a user / service identity                   | an **agent action** or tool call                   |
| Timing   | at the transport boundary, before dispatch  | inside the agent loop, per step                    |
| Inputs   | principal, operation, resource              | action, budget consumed, data classification, tool |
| Output   | allow / deny                                | allow / deny / **allow-with-obligations**          |
| Maps to  | Cedar · Verified Permissions · OPA          | AgentCore Policy · Bedrock Guardrails              |

```ts
export interface AuthorizationPort {
  can(
    p: Principal,
    action: ActionId,
    resource: ResourceRef,
    ctx?: AuthzContext,
  ): Promise<Result<AuthzDecision>>;
}

export interface PolicyPort {
  evaluate(req: PolicyRequest): Promise<Result<PolicyDecision>>;
}

export type PolicyDecision =
  | { readonly effect: 'allow' }
  | { readonly effect: 'allow'; readonly obligations: readonly Obligation[] } // e.g. redact PII
  | { readonly effect: 'deny'; readonly reason: string; readonly ruleId: string };
```

**Obligations are the reason `PolicyPort` cannot collapse into `AuthorizationPort`.** "Allow,
but redact account IDs" and "allow, but cap this invocation at 50k tokens" are not decisions
an AuthZ system expresses. An autonomous agent needs exactly that shape, and a future
Compliance Agent depends on it.

### `AuditPort` — not a logger

```ts
export interface AuditPort {
  record(event: AuditEvent): Promise<Result<void>>;
}

export interface AuditEvent {
  readonly action: ActionId; // 'finops.cost_explorer.query'
  readonly principal: Principal;
  readonly resource: ResourceRef;
  readonly outcome: 'success' | 'failure' | 'denied';
  readonly occurredAt: Iso8601DateTime;
  readonly correlationId: string;
  readonly attributes: Readonly<Record<string, JsonValue>>;
}
```

Logs are operational, sampled and lossy. Audit is a **compliance artifact** — complete,
immutable, retained, tamper-evident. Conflating them means either unaffordable log retention
or an unusable audit trail. Every MCP tool call, every AWS read, every policy denial and
every agent decision is audited. This is what makes a Compliance Agent feasible later rather
than a rewrite.

---

## 5. Observability Ports

```ts
export interface MetricsPort {
  counter(name: string, value?: number, dims?: Dimensions): void;
  gauge(name: string, value: number, dims?: Dimensions): void;
  histogram(name: string, value: number, unit: Unit, dims?: Dimensions): void;
}

export interface TracingPort {
  withSpan<T>(
    name: string,
    fn: (span: Span) => Promise<T>,
    attrs?: SpanAttributes,
  ): Promise<T>;
  currentContext(): TraceContext | null;
}
```

`TracingPort` is separate from `LoggerPort` because trace context must propagate across the
MCP boundary and into AgentCore, where the transport is HTTP headers rather than log fields.
The `NoOpTracer` default costs nothing until ADOT is wired in Milestone 9.

---

## 6. Grouped `PluginContext`

Nineteen flat properties would be unnavigable. The context is grouped by concern:

```ts
export interface PluginContext {
  readonly config: PluginConfig;

  readonly ai: {
    readonly llm: LLMPort;
    readonly embeddings: EmbeddingPort;
    readonly vectors: VectorStorePort;
    readonly memory: MemoryPort;
    readonly prompts: PromptRegistry;
  };
  readonly data: { storage: StoragePort; cache: CachePort };
  readonly messaging: { events: EventBusPort; notifications: NotificationPort };
  readonly scheduling: { scheduler: SchedulerPort };
  readonly security: {
    secrets: SecretsPort;
    authz: AuthorizationPort;
    policy: PolicyPort;
    audit: AuditPort;
  };
  readonly observability: {
    logger: LoggerPort;
    metrics: MetricsPort;
    tracing: TracingPort;
  };
  readonly platform: { clock: ClockPort; flags: FeatureFlagPort; ids: IdGeneratorPort };

  readonly tools: McpToolClient; // client side only
  resolve<T>(token: PortToken<T>): T; // host-bound, plugin-declared ports
}
```

A plugin that never touches vectors simply never reads `ctx.ai.vectors`. Unused ports cost
nothing — in-memory defaults are lazily constructed.

---

## 7. Scope for Milestone 2

Per the "define contracts, don't implement" instruction:

- **All 19 interfaces** land, fully typed, with TSDoc explaining semantics, failure modes and
  invariants.
- **In-memory adapters** land only where they make the system runnable or testable —
  see the table in §2.
- `LLMPort` gets `FakeLLM` (fixture-driven) so the FinOps agent is testable at Milestone 6
  with no provider, no credentials and deterministic output. That is a test double, not an
  implementation.
- `EmbeddingPort` ships as contract only. Nothing in the MVP embeds anything, and a fake
  would be dead code.
- **Contract tests** ship per port: a shared conformance suite every future adapter must
  pass. This is what actually guarantees a DynamoDB `StoragePort` behaves like the in-memory
  one, rather than hoping it does.
