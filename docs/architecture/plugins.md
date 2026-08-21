# CloudPilot AI — Plugin Architecture

> **Status:** Approved (Milestone 0 complete)
> Companion to [`./README.md`](./README.md), [`./ports.md`](./ports.md) and
> [`./transports.md`](./transports.md)
>
> **Superseded in this revision:** `RouteDefinition` (§7) and the separate `tools` /`routes`
> contributions are replaced by transport-neutral **Operations** — see
> [`./transports.md`](./transports.md). The port list in §6 is superseded by the full
> catalogue in [`./ports.md`](./ports.md).

---

## 1. Platform vs. Plugin

The repository splits into two tiers with a **one-directional** relationship:

```
PLATFORM  (stable, versioned, owns no business logic)
   types · shared · config · logging · kernel · agent · mcp · aws · ui
                              ▲
                              │  plugins depend on the platform
                              │  the platform NEVER depends on a plugin
                              │
PLUGINS   (business capabilities, mutually invisible)
   plugins/finops   [plugins/incident]   [plugins/security]   …
```

**A plugin is a business capability.** It owns its `domain`, `application`,
`infrastructure`, `agent`, `prompts`, `tools`, `events` and `routes`. It is the unit of
ownership, review and release.

`packages/kernel` is the **Plugin SDK** — the entire contract surface a plugin is allowed
to see. If something isn't reachable through `kernel`, a plugin cannot use it.

---

## 2. Plugin Anatomy

```
plugins/finops/
├── package.json                    { "cloudpilot": { "plugin": "./dist/plugin.js" } }
├── prompts/                        ◄── versioned Markdown, the source of truth
│   ├── weekly-cost-summary.v1.md
│   └── weekly-cost-summary.v2.md
└── src/
    ├── plugin.ts                   the manifest — default export PluginDefinition
    ├── domain/                     pure, zero I/O
    │     CostReport · ServiceCost · CostDelta · SpendRanking
    │     rankServicesBySpend() · computeWeekOverWeekDelta()
    ├── application/
    │     use-cases/  GenerateWeeklyCostReportUseCase
    │     ports/      CostExplorerPort · SummarizerPort · ReportRendererPort
    ├── infrastructure/             adapters implementing the ports above
    │     McpCostExplorerAdapter · MarkdownReportRenderer · StorageReportRepository
    ├── agent/                      FinOpsAgent implements Agent
    ├── operations/                 transport-neutral callable units
    │     finops.cost.get_and_usage      exposure: { mcp }
    │     finops.reports.weekly.get      exposure: { rest, cli, graphql }
    │     finops.reports.weekly.generate exposure: { rest, cli }
    ├── events/                     published contracts + consumed subscriptions
    │     published/  finops.weekly_report.generated.v1
    │     consumed/   (none in MVP)
    └── ui/                         declarative WidgetDescriptor metadata (pure JSON)
          Weekly Cost · Top Services · Cost Trend · AI Insights
```

`operations/` replaces the earlier `tools/` + `routes/` split — they were two names for the
same thing. `ui/` contains **no React**; see [`transports.md §5`](./transports.md).

### The manifest contract

```ts
/** Static, declarative identity. Validated before a single line of plugin code runs. */
export interface PluginManifest {
  readonly id: PluginId; // 'finops' — globally unique, stable, immutable
  readonly name: string; // human-readable display name
  readonly version: SemVer; // the plugin's own version
  readonly description: string;
  readonly author: PluginAuthor; // name, optional email/url
  readonly license: string; // SPDX identifier, e.g. 'Apache-2.0'

  /** Refuses to load against an older platform rather than failing obscurely later. */
  readonly minimumPlatformVersion: SemVer;

  /** Absent → refuse to load. The failure is at boot, not mid-request. */
  readonly requiredPorts: readonly PortToken<unknown>[];
  /** Absent → degrade. `ctx.optional(token)` returns undefined. */
  readonly optionalPorts: readonly PortToken<unknown>[];

  /** What the plugin needs to DO. Deny-by-default; undeclared actions are refused. */
  readonly permissions: readonly Permission[];
  /** What the plugin OFFERS. The discovery surface for humans, UI and agents. */
  readonly capabilities: readonly Capability[];
  /** Transports its operations may use. An operation exceeding this fails validation. */
  readonly transports: readonly TransportKind[];
}

export interface PluginDefinition extends PluginManifest {
  /** Ports resolved, config validated. No traffic yet. */
  onLoad?(ctx: PluginContext): Promise<Result<void, CloudPilotError>>;

  /** Runs only when the persisted version differs from the loaded one. */
  onUpgrade?(ctx: PluginContext, from: SemVer): Promise<Result<void, CloudPilotError>>;

  /** The single entry point for contributions. Required. */
  register(ctx: PluginContext): Promise<Result<PluginRegistration, CloudPilotError>>;

  /** Host has wired everything. Open connections and subscribe here. */
  onStart?(ctx: PluginContext): Promise<Result<void, CloudPilotError>>;

  /** Graceful shutdown: drain, flush, close. Must be idempotent. */
  onStop?(ctx: PluginContext): Promise<Result<void, CloudPilotError>>;

  /** Liveness and readiness. Defaults to healthy when omitted. */
  health?(ctx: PluginContext): Promise<PluginHealth>;
}

/** Everything a plugin is permitted to see. Injected by the host.
 *  Full port catalogue and grouped shape: ./ports.md §6 */
export interface PluginContext {
  readonly config: PluginConfig; // namespaced, pre-validated
  readonly ai: { llm; embeddings; vectors; memory; prompts };
  readonly data: { storage; cache }; // namespaced to this plugin
  readonly messaging: { events; notifications };
  readonly scheduling: { scheduler };
  readonly security: { secrets; authz; policy; audit };
  readonly observability: { logger; metrics; tracing };
  readonly platform: { clock; flags; ids };
  readonly tools: McpToolClient; // client side only — never the server
  resolve<T>(token: PortToken<T>): T; // host-bound, plugin-declared ports
}

/** Everything a plugin contributes back to the host.
 *  `operations` replaces the earlier `tools` + `routes`: see ./transports.md */
export interface PluginRegistration {
  readonly agents: readonly Agent[];
  readonly operations: readonly OperationDefinition[];
  readonly subscriptions: readonly EventSubscription<unknown>[];
  readonly schedules: readonly ScheduleDefinition[];
  readonly ui: readonly WidgetDescriptor[];
}
```

`register()` is the **only** entry point for contributions. A plugin cannot reach into the
host, and the host cannot reach into a plugin beyond this contract.

### Lifecycle

Strictly ordered. Every hook returns `Result`, so a plugin failing to start is a value the
host handles — it isolates and reports the failure rather than taking the process down.

```
        resolve ports ─┐
                       ▼
   onUpgrade?  ──►  onLoad?  ──►  register  ──►  onStart?  ──►  [serving]
   (version                                                         │
    changed)                                                        ▼
                                                                 onStop?
```

| Hook        | Runs when                          | May do                                                                        |
| ----------- | ---------------------------------- | ----------------------------------------------------------------------------- |
| `onUpgrade` | persisted version ≠ loaded version | migrate stored data; runs **before** `onLoad` so nothing reads a stale schema |
| `onLoad`    | after ports resolve                | validate config, warm caches. **No traffic yet.**                             |
| `register`  | always                             | return contributions. Must be **pure** — no I/O, no side effects              |
| `onStart`   | after the host wires contributions | open connections, subscribe, start timers                                     |
| `onStop`    | shutdown or unload                 | drain, flush, close. **Idempotent** — it may be called twice                  |

`register` being side-effect-free is what allows the host to inspect a plugin's contributions
without starting it — needed for CLI `--help`, OpenAPI generation and manifest validation in CI.

`onStop` idempotency matters because a crash during startup calls it on a partially started
plugin, and the shutdown path may then call it again.

### `PluginHealth`

```ts
export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy';

export interface PluginHealth {
  readonly status: HealthStatus;
  readonly checkedAt: Iso8601DateTime;
  readonly checks: readonly HealthCheck[];
  readonly message?: string;
}

export interface HealthCheck {
  readonly name: string;
  readonly status: HealthStatus;
  readonly observedValue?: JsonValue;
  readonly message?: string;
  readonly durationMs?: number;
}
```

**Three states, not two.** `degraded` is the one that earns its place: a plugin whose cache
is cold or whose optional port is unbound still serves correctly and must not be pulled from
rotation, but the condition must be visible. Collapsing it into a boolean forces a choice
between a false alarm and silence.

The host aggregates plugin health **worst-of** into platform health. The AgentCore `/ping`
contract is binary, so the runtime adapter maps `healthy`/`degraded` → `Healthy` and
`unhealthy` → unhealthy; the granular detail remains available on a separate endpoint.

### `Permission` and `Capability` — deliberately different

```ts
/** What the plugin needs to DO. Reviewed, enforced, and used to generate IAM. */
export interface Permission {
  readonly action: string; // 'aws:ce:GetCostAndUsage' · 'storage:write' · 'llm:invoke'
  readonly resource?: string; // optional scope
  readonly reason: string; // WHY — surfaced in review and in audit records
}

/** What the plugin OFFERS. The discovery surface. */
export interface Capability {
  readonly id: string; // 'finops.weekly-cost-report'
  readonly kind: 'agent' | 'operation' | 'report' | 'insight';
  readonly summary: string;
}
```

`permissions` is a capability-security declaration: the host denies any action a plugin did
not declare, `reason` makes a permission diff reviewable, and Terraform can derive
least-privilege IAM from the same list rather than from a hand-maintained policy document.

`capabilities` is not a duplicate of `operations`. Operations are concrete callable units;
a capability is the advertised, human- and LLM-readable feature that may span several of
them. It is what the Chat page and a future routing agent enumerate.

---

## 3. Zero Compile-Time Coupling Between Plugins

Enforced by `dependency-cruiser` as a build-failing rule:

```
plugins/*  ✗→  plugins/*        no plugin may import another, ever
plugins/*  ✗→  packages/aws     AWS reached only via injected ports / MCP
plugins/*  ✗→  packages/mcp/server
plugins/*  ✓→  packages/{kernel, agent, shared, types, logging}
```

### The unavoidable trade-off

If plugin B imports plugin A's event type, that **is** a compile-time edge — no amount of
indirection changes it. So events are **schema-first, not type-first**:

- The **producer** publishes a versioned name plus an opaque payload.
- The **consumer** declares its _own_ Zod schema for the payload it expects and validates
  at the boundary.

```ts
export interface DomainEvent<P = unknown> {
  readonly name: string; // 'finops.weekly_report.generated'
  readonly version: number; // payload contract version
  readonly source: string; // producing plugin id
  readonly occurredAt: Iso8601DateTime;
  readonly correlationId: string;
  readonly payload: P;
}

export interface EventSubscription<P> {
  readonly eventName: string;
  readonly version: number;
  readonly schema: ZodType<P>; // ◄── declared by the CONSUMER
  handle(event: DomainEvent<P>, ctx: HandlerContext): Promise<void>;
}
```

This is the consumer-driven-contract pattern. **We trade compile-time type-safety across
the boundary for genuine decoupling, and buy the safety back at runtime** via schema
validation — which is the only honest option across a boundary that is decoupled _by design_.
A schema mismatch surfaces as a validated, logged, metric-emitting rejection rather than a
silent `undefined`.

Event names and payload schemas are documented in each plugin's `events/published/` and
verified by contract tests. Breaking a payload means publishing `.v2` alongside `.v1`.

---

## 4. Plugin Discovery — Adding an Agent Without Touching Existing Code

The goal: **new agent = new directory + one config entry. No existing source file changes.**

Naive `await import(pluginName)` defeats bundler static analysis and breaks the Next.js
build. Two runtimes, one contract:

| Runtime                                                | Mechanism                                           |
| ------------------------------------------------------ | --------------------------------------------------- |
| `apps/cli`, MCP server, AgentCore runtime (plain Node) | True dynamic `import()` from the manifest           |
| `apps/web` (bundled)                                   | Build-time codegen emits `src/generated/plugins.ts` |

The codegen step (`turbo run codegen`) scans the workspace for packages declaring a
`cloudpilot.plugin` field in `package.json`, cross-references the environment's manifest,
and emits a static import barrel. **It is generated, never hand-edited** — so adding a plugin
modifies no existing source.

```jsonc
// cloudpilot.plugins.json — configuration, not code
{
  "plugins": [
    { "package": "@cloudpilot/plugin-finops", "enabled": true },
    // adding a plugin = adding a line here
  ],
}
```

Per-environment enable/disable falls out for free, which is how a Security Agent ships to
staging before production.

**Full checklist to add an Incident Agent later:**

1. `plugins/incident/` with a `cloudpilot.plugin` entry in its `package.json`
2. One line in `cloudpilot.plugins.json`
3. That's it — no platform package and no other plugin is modified.

---

## 5. Prompts as Versioned Markdown

**No prompt text may appear in a `.ts` file.** Enforced by an ESLint rule flagging
multi-line string literals containing prompt markers in `agent/` and `application/`.

```markdown
---
id: finops.weekly-cost-summary
version: 1
description: Summarizes a weekly AWS cost report
model: claude-sonnet
temperature: 0.2
maxTokens: 2000
variables:
  - { name: reportMarkdown, type: string, required: true }
  - { name: periodLabel, type: string, required: true }
---

## System

You are a FinOps analyst...

## User

Analyse the following AWS cost report for {{periodLabel}}...

{{reportMarkdown}}
```

`PromptRegistry` (in `packages/agent`) parses frontmatter, validates supplied variables
against the declared schema, and renders the template. Resolution is explicit and pinned:

```ts
const prompt = ctx.prompts.get('finops.weekly-cost-summary', 1);
```

**Why pinned versions?** A prompt change is a behaviour change. Pinning makes it reviewable
in a diff, A/B-testable, and rollback-able without a code deploy.

**Bundler reality:** `.md` files are not shipped by bundlers. Build-time codegen compiles
`prompts/**/*.md` into a generated asset map. The `.md` files remain the _only_ thing an
author edits; the generated module is never committed by hand. This satisfies the
requirement in every runtime including edge, where `fs` is unavailable.

Prompt rendering is golden-snapshot tested — prompts are tested artifacts, not string literals.

---

## 6. Capability Ports — Defined Day One

**Superseded by the full catalogue in [`./ports.md`](./ports.md)** — 19 ports covering AI
(`LLM`, `Embedding`, `VectorStore`, `Memory`), data, messaging, scheduling, security
(`Secrets`, `Authorization`, `Policy`, `Audit`), observability (`Logger`, `Metrics`,
`Tracing`) and platform (`Clock`, `FeatureFlag`, `IdGenerator`).

All interfaces live in `packages/kernel/src/ports/`; in-memory adapters live in
`packages/kernel/src/adapters/memory/`. Production adapters arrive later **without any
business logic changing**, because business logic only ever sees the port. A representative
sample:

| Port               | MVP adapter                   | Production path                       |
| ------------------ | ----------------------------- | ------------------------------------- |
| `LLMPort`          | `FakeLLM` (fixture-driven)    | Bedrock · Anthropic · OpenAI · Gemini |
| `StoragePort`      | `InMemoryStorage`             | S3 / DynamoDB                         |
| `CachePort`        | `InMemoryCache` (TTL + LRU)   | DynamoDB TTL / ElastiCache            |
| `EventBusPort`     | `InProcessEventBus`           | EventBridge / SNS+SQS                 |
| `NotificationPort` | `ConsoleNotifier`             | SES · SNS · Slack · Teams             |
| `SchedulerPort`    | `InMemoryScheduler`           | EventBridge Scheduler                 |
| `MemoryPort`       | `InMemoryAgentMemory`         | **AgentCore Memory**                  |
| `PolicyPort`       | `DenyAllPolicy` ⚠ fail-closed | AgentCore Policy · Guardrails         |
| `ClockPort`        | `SystemClock` / `FixedClock`  | —                                     |

```ts
export interface StoragePort {
  get<T>(ns: Namespace, key: string, schema: ZodType<T>): Promise<Result<T | null>>;
  put<T>(ns: Namespace, key: string, value: T): Promise<Result<void>>;
  delete(ns: Namespace, key: string): Promise<Result<void>>;
  list(ns: Namespace, prefix: string, page?: PageToken): Promise<Result<Page<string>>>;
}

export interface CachePort {
  getOrSet<T>(key: string, ttl: Seconds, load: () => Promise<T>): Promise<Result<T>>;
  invalidate(keyOrPrefix: string): Promise<Result<void>>;
}

export interface SchedulerPort {
  schedule(job: ScheduleDefinition): Promise<Result<ScheduleHandle>>;
  cancel(handle: ScheduleHandle): Promise<Result<void>>;
}

export interface NotificationPort {
  send(target: NotificationTarget, message: NotificationMessage): Promise<Result<void>>;
}

export interface MemoryPort {
  append(session: SessionId, entry: MemoryEntry): Promise<Result<void>>;
  recall(session: SessionId, query: RecallQuery): Promise<Result<readonly MemoryEntry[]>>;
}
```

Every port returns `Result` — failures are values, not thrown exceptions. Every port is
namespaced per plugin, so one plugin cannot read another's stored state even at runtime.

**Two things this buys immediately, not "eventually":**

- `SchedulerPort` is how the Weekly Cost Report becomes genuinely _weekly_ rather than
  on-demand — and it stays a one-line binding change from in-memory to EventBridge.
- `MemoryPort` maps directly onto **AgentCore Memory**, so the Chat page gains conversational
  continuity without the FinOps use case changing at all.

---

## 7. Operations Without Touching the Host

> **Revised.** `RouteDefinition` is withdrawn — `method` and `path` leaked HTTP into plugin
> code. Plugins now contribute transport-neutral **Operations**; see
> [`./transports.md`](./transports.md) for the full contract.

Next.js uses filesystem routing, which cannot be extended dynamically. The host therefore
declares **one** catch-all handler, written once and never modified per plugin:

```
apps/web/src/app/api/p/[plugin]/[...path]/route.ts
```

It resolves the plugin from the registry, matches the `OperationDefinition`, and delegates to
`packages/transport/http`. The same operation is simultaneously reachable as an MCP tool, a
CLI command and — later — a GraphQL field, with no plugin change.

Validation, authentication, `AuthorizationPort`, `PolicyPort`, tracing, audit and error
mapping run in one shared pipeline for every transport, so a plugin author cannot forget them.

---

## 8. Updated Dependency Graph

```
                              ┌─────────┐
                              │  types  │  type-only, zero deps
                              └────┬────┘
                              ┌────▼────┐
                              │ shared  │  Result · errors · Money · retry
                              └────┬────┘
                              ┌────▼─────┐
                              │  kernel  │  ◄── THE PLUGIN SDK
                              │  ALL 19 port contracts
                              │  plugin runtime · event bus
                              │  in-memory adapters
                              │  ⚠ no SDK · no cloud · no framework
                              └────┬─────┘
        ┌──────────┬───────────────┼───────────────┬──────────┐
   ┌────▼────┐┌────▼────┐    ┌─────▼────┐    ┌─────▼────┐┌────▼────┐
   │ config  ││ logging │    │   aws    │    │   mcp    ││  agent  │
   │ consumes││ pino    │    │ adapters:│    │ /server ─┼┼─► aws   │
   │ Secrets ││ OTel    │    │ LLM(Bed‑ │    │ /client  ││ Strands │
   │  Port   ││ adapter │    │ rock)·S3 │    │ /testing ││ Prompt  │
   │         ││ for Log/│    │ DDB·SNS  │    │          ││Registry │
   │         ││Metrics/ │    │ ⚠ only   │    │          ││ ✗ no aws│
   │         ││ Tracing │    │ @aws-sdk │    │          ││         │
   └─────────┘└─────────┘    └────┬─────┘    └─────┬────┘└────┬────┘
                                  │                │ (client) │
                             ┌────▼────┐           │          │
                             │transport│           │          │
                             │ http·mcp│◄──────────┘          │
                             │ cli·gql │                      │
                             └────┬────┘                      │
                                  │        ┌──────────────────▼──────┐
                                  │        │    plugins/finops       │
                                  │        │  domain · application   │
                                  │        │  infrastructure · agent │
                                  │        │  prompts · operations   │
                                  │        │  events · ui (JSON)     │
                                  │        │  ✗ no react/next/http   │
                                  │        └────────────┬────────────┘
                    ┌──────────┐  │                     │
                    │    ui    │──┼──► types            │
                    └─────┬────┘  │                     │
                          └───────┴──────────┬──────────┘
                        ┌────────────────────▼──────────────┐
                        │ apps/web · apps/cli · mcp-server  │
                        │ bind ports → adapters             │  the ONLY tier
                        │ load plugins · mount transports   │  that sees all
                        └───────────────────────────────────┘
```

Note two consequences of the AI-provider-agnosticism requirement, visible in the graph:
`agent` no longer touches `aws` at all (it consumes `LLMPort`), and `logging` demoted from a
contract owner to a plain adapter.

### Enforced rules

| Rule                                                 | Rationale                                                  |
| ---------------------------------------------------- | ---------------------------------------------------------- |
| `plugins/*` ✗→ `plugins/*`                           | **the central invariant** — capabilities stay independent  |
| `plugins/*` ✗→ `aws`                                 | AWS only via MCP or injected ports                         |
| `plugins/*` ✗→ `mcp/server`                          | plugins are tool _authors_ and tool _clients_, never hosts |
| platform ✗→ `plugins/*`                              | the platform must never know a capability exists           |
| `agent` ✗→ `plugins/*`                               | keeps the agent kernel domain-agnostic                     |
| `kernel` ✗→ `aws`, any SDK, any framework            | kernel stays cloud-neutral and unit-testable               |
| `agent` ✗→ `aws`                                     | **new** — `LLMPort` removed the last Bedrock edge          |
| `plugins/*` ✗→ `react`, `next`, `express`, `graphql` | plugins are framework- and transport-free                  |
| `plugins/*` ✗→ `transport`, `ui`                     | plugins declare exposure; they never bind it               |
| `transport` ✗→ `plugins/*`                           | adapters are generic; never special-case a plugin          |
| `ui` ✗→ anything but `types`                         | design system stays pure                                   |
| `domain/` ✗→ `infrastructure/`                       | the Dependency Rule, inside each plugin                    |
| any ✗→ `@aws-sdk/*` except `aws`                     | single anti-corruption layer                               |
| any ✗→ `process.env` except `config`                 | hermetic tests                                             |
| any ✗→ vendor model ids outside config               | provider agnosticism via `ModelAlias`                      |
| no prompt text in `.ts`                              | prompts are versioned Markdown artifacts                   |

A plugin's `package.json` dependencies are additionally lint-checked against an allow-list:
`@cloudpilot/{kernel,agent,shared,types}` and `zod`. Nothing else may appear.

---

## 9. How a Plugin Reaches AWS

A plugin may not import `packages/aws`. It gets AWS data two ways, both injected:

1. **Through MCP** _(all agent tool use)_ — `ctx.tools` is an MCP **client**. The agent calls
   `finops.get_cost_and_usage`; the MCP **server** process holds the only AWS credentials.
2. **Through a plugin-declared port** _(tool implementations)_ — the plugin declares
   `CostExplorerPort` in its own `application/ports/`. The composition root binds
   `packages/aws`'s gateway to that token. The plugin depends on **its own interface**; the
   host owns the binding.

```
plugin declares  CostExplorerPort        (interface, in the plugin)
host binds       AwsCostExplorerGateway  (implementation, in packages/aws)
plugin receives  ctx.resolve(CostExplorerPort)
```

Textbook Dependency Inversion: the plugin never learns that AWS exists, and swapping in a
recorded fixture for tests is a one-line rebinding.

---

## 10. Impact on the Milestone Plan

See [`README.md §8`](./README.md) for the authoritative plan. The plugin and port
requirements reshape it as follows:

| #   | Milestone                | Change                                                                                       |
| --- | ------------------------ | -------------------------------------------------------------------------------------------- |
| 2   | `packages/kernel`        | **all 19 port contracts** + in-memory adapters + plugin runtime + `EventBus`                 |
| 3   | `packages/aws`           | now also supplies `LLMPort` (Bedrock) — production `Storage`/`Cache` adapters deferred to M9 |
| 4   | `packages/mcp`           | tool registry populated _from plugin operations_, not hard-coded                             |
| 5   | `packages/agent`         | `PromptRegistry` + Markdown loader; consumes `LLMPort`, **never Bedrock directly**           |
| 6   | `plugins/finops`         | a **plugin** contributing agent + operations + events + JSON UI                              |
| —   | **`packages/transport`** | **new** — http · mcp · cli adapters; graphql later                                           |
| 8   | `apps/web`               | catch-all operation route + plugin codegen + `WidgetRegistry`                                |

Milestone 2 grows the most: ports and the plugin runtime are foundational and cannot be
retrofitted. Everything after it gets simpler, because plugins compose rather than integrate.
