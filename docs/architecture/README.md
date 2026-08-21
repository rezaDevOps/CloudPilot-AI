# CloudPilot AI — Architecture

> **Status:** Approved (Milestone 0 complete)
> **Tagline:** AI-powered AWS Operations Copilot

---

## 1. Architectural Goals

CloudPilot AI is an **AI Operations Platform for AWS**, not a Cost Explorer UI. FinOps is
the first _bounded context_ to be implemented, but the system must accept an Incident,
Security, Reliability or Compliance agent later **without modifying existing code**.

Five forces drive every decision below:

| #   | Force                                                         | Consequence                                                                         |
| --- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1   | Every business capability is a **plugin**                     | Platform/plugin split; plugins own domain→routes end-to-end                         |
| 2   | New agents must be additive, touching **no existing package** | Manifest-driven plugin discovery, never static imports of plugins                   |
| 3   | Plugins must never depend on each other at compile time       | Communication only via public interfaces and **domain events**                      |
| 4   | The agent must never touch AWS data-plane APIs directly       | MCP is a **structurally enforced** choke point, not a convention                    |
| 5   | Domain logic must be testable without AWS, network or LLM     | Ports & Adapters; pure domain core; in-memory MCP transport                         |
| 6   | Infrastructure choices must be reversible                     | `Storage`/`Cache`/`Notification`/`Scheduler`/`Memory`/`EventBus` ports from day one |
| 7   | Prompts are behaviour and must be reviewable                  | Versioned Markdown files, never TypeScript string literals                          |
| 8   | The platform must be **AI-provider agnostic**                 | `LLMPort` + logical `ModelAlias`; no vendor model id outside config                 |
| 9   | Plugins must be **framework- and transport-agnostic**         | Transport-neutral Operations; no React/Next/HTTP in plugins                         |
| 10  | Cost Explorer bills **$0.01 per API request**                 | Caching and request budgets are architectural, not an afterthought                  |
| 11  | Money must never be a float                                   | `Money` value object over scaled `bigint`                                           |

> **This document is the overview. Three companions carry the detail:**
>
> - [`./plugins.md`](./plugins.md) — plugin contract, domain events, discovery, prompts
> - [`./ports.md`](./ports.md) — all 19 port contracts and default implementations
> - [`./transports.md`](./transports.md) — Operations, REST/MCP/CLI/GraphQL, framework-free UI
> - [`./ui.md`](./ui.md) — the design system: view models, the purity rule and how it is enforced
> - [`./web.md`](./web.md) — the BFF: request lifecycle, tenancy, widget resolution, error isolation
> - [`./deployment.md`](./deployment.md) — the AWS deployment: topology, IAM, cost, DR
> - [`./deployment-review.md`](./deployment-review.md) — M9 security and cost review, and the verification boundary
> - [`./production-readiness.md`](./production-readiness.md) — **M10: what is verified, what is not, and the staging blocker**

---

## 2. Style: Clean Architecture + DDD, per Plugin

We do **not** use a single global `domain/` `application/` `infrastructure/` split.
Each plugin (`plugins/finops`, later `plugins/incident`, …) is a bounded context containing
its own full stack. This keeps capabilities independently deployable, independently ownable,
and independently removable.

```
┌──────────────────────────────────────────────────────────────┐
│  Delivery        apps/web (Next.js BFF) · apps/cli · AgentCore│  ← composition roots
│                  load plugins · bind ports → adapters         │
├──────────────────────────────────────────────────────────────┤
│  Contribution    agent · tools · routes · events · schedules  │  ← PluginRegistration
├──────────────────────────────────────────────────────────────┤
│  Infrastructure  McpCostExplorerAdapter · MarkdownRenderer ·  │  ← implements ports
│                  StorageReportRepository                      │
├──────────────────────────────────────────────────────────────┤
│  Application     GenerateWeeklyCostReportUseCase              │  ← owns the ports
│                  ports: CostExplorerPort · SummarizerPort · … │
├──────────────────────────────────────────────────────────────┤
│  Domain          CostReport · ServiceCost · Money · CostDelta │  ← zero I/O, pure
└──────────────────────────────────────────────────────────────┘
                   dependencies point DOWNWARD only
```

**The Dependency Rule:** inner layers never reference outer layers. `application` declares
the interface it needs (`CostDataPort`); `infrastructure` conforms to it. Swapping MCP for a
cached DynamoDB-backed source later touches exactly one file.

---

## 3. Monorepo Structure

```
cloudpilot-ai/
├── apps/                         ── COMPOSITION ROOTS (may see everything)
│   ├── web/                      Next.js App Router — dashboard, BFF, plugin catch-all route
│   ├── cli/                      [PROPOSED] console entrypoint for the MVP report
│   └── mcp-server/               [PROPOSED] standalone MCP server process — holds AWS creds
│
├── packages/                     ── PLATFORM (stable; never depends on a plugin)
│   ├── types/                    type-only contracts (emits no JS)
│   ├── shared/                   Shared Kernel: Result, errors, Money, retry
│   ├── kernel/                   ★ THE PLUGIN SDK — owns EVERY port contract
│   │                             ports/ai/            LLM · Embedding · VectorStore · Memory
│   │                             ports/data/          Storage · Cache
│   │                             ports/messaging/     EventBus · Notification
│   │                             ports/scheduling/    Scheduler
│   │                             ports/security/      Secrets · Authorization · Policy · Audit
│   │                             ports/observability/ Logger · Metrics · Tracing
│   │                             ports/platform/      Clock · FeatureFlag · IdGenerator
│   │                             plugin/  PluginDefinition · PluginHost · PluginContext
│   │                             adapters/memory/  in-memory impls where appropriate
│   │                             ⚠ no SDK, no cloud provider, no framework
│   ├── config/                   env validation (zod), typed config; consumes SecretsPort
│   ├── logging/                  ADAPTER ONLY — pino/OTel impls of Logger/Metrics/Tracing
│   ├── aws/                      AWS SDK v3 ACL (ONLY @aws-sdk importer)
│   │                             supplies BedrockLLMAdapter, S3Storage, DynamoCache, …
│   ├── mcp/                      MCP protocol: /server (uses aws) · /client · /testing
│   ├── transport/                Operation → REST · MCP · CLI · GraphQL bindings
│   ├── agent/                    agent kernel — Strands, PromptRegistry, AgentCore runtime
│   │                             consumes LLMPort; ✗ never imports aws
│   └── ui/                       design system; one component per widget category
│                                 (Tailwind v4 + Recharts). Pure rendering: no fetch, no
│                                 config, no authorization. WidgetRegistry lives in the
│                                 kernel, because permission filtering runs server-side.
│                                 See docs/architecture/ui.md
│
├── plugins/                      ── BUSINESS CAPABILITIES (mutually invisible)
│   └── finops/                   domain · application · infrastructure · agent
│       ├── prompts/*.md          versioned Markdown prompts
│       └── src/{operations,events,ui}/
│       ⚠ deps allow-list: @cloudpilot/{kernel,agent,shared,types} + zod
│
├── cloudpilot.plugins.json       plugin manifest — configuration, not code
├── tooling/                      [PROPOSED] tsconfig / eslint / prettier / vitest presets
├── terraform/                    IAM, Bedrock, AgentCore, observability, per-env stacks
├── docs/                         architecture, ADRs, runbooks
└── .github/                      CI: lint → typecheck → test → boundaries → build
```

The `packages/` ↔ `plugins/` split is deliberate and visible in the tree: it makes the
platform/capability boundary impossible to blur by accident.

---

## 4. Package Responsibilities

### `packages/types` — the graph root

Type-only contracts. **Emits no JavaScript**, has **zero dependencies**.

Holds cross-context contracts: `AgentDescriptor`, `AgentInvocation`, `AgentResult`,
`ToolDescriptor`, the `Result<T, E>` _type_, branded primitives (`Iso8601Date`,
`AwsRegion`, `AccountId`), and report DTOs shared between server and UI.

_Why separate from `shared`?_ `shared` ships runtime code. `types` ships nothing, so every
package — including `ui` in the browser bundle — can depend on it at literally zero cost
and with zero possibility of a dependency cycle. It is the root of the graph.

### `packages/shared` — DDD Shared Kernel

- `Result` / `ok()` / `err()` — explicit error channel; exceptions reserved for bugs
- Error taxonomy: `CloudPilotError` → `DomainError`, `ValidationError`,
  `InfrastructureError`, `ExternalServiceError`, `ConfigurationError`.
  Every error carries `code`, `retryable`, `cause`, `context`.
- **`Money`** — currency-aware value object over a `bigint` scaled to 1e-8.
  Cost Explorer returns strings like `"12.3456789012"`; IEEE-754 doubles silently lose
  precision when summing thousands of line items. Rounding becomes an _explicit
  presentation-layer decision_, never an accident.
- `ReportPeriod` / `DateRange` value objects with invariant enforcement
- `retry()` — exponential backoff with **full jitter**, honours `error.retryable`, deadline-aware
- `CircuitBreaker`
- `Clock` port (`SystemClock` / `FixedClock`) — makes "previous seven days" deterministic in tests

### `packages/config` — configuration & secrets

A single Zod `platformConfigSchema`, parsed **once at boot**, reporting **every** problem at
once and naming the offending environment variable alongside the config path — an operator
fixing a deployment one variable per restart is a poor experience. Every nested group carries a
default, so a container with no variables set still starts.

Secret **references** (`secret://db/password`) are resolved at boot through the kernel's
`SecretsPort`, so the store behind them (SSM, Secrets Manager, a vault) is a binding decision.
Resolution returns _paths_, never values, and an unresolvable reference fails at startup rather
than later on a request path where the cause is far harder to see.

`redactConfig()` is driven by a declared `SENSITIVE_PATHS` list rather than by inspecting
values: a new credential-bearing field is protected by adding one entry, not by hoping a
heuristic catches it.

**Hard rule:** `process.env` may be read _only_ inside this package — enforced by ESLint
`no-restricted-properties`, with `tooling/eslint-config/app.js` lifting the ban for composition
roots, which is where environment legitimately enters a process. Config is a value object passed
via DI, never read from deep in a call stack. This is what makes every downstream unit test
hermetic.

One production guard lives here rather than in a binding: `allowInsecureLocalAuth` is **refused**
when `NODE_ENV=production`. A single environment variable must never be able to disable
authorization on a deployed service.

### `packages/logging` — observability

Adapters only — the `LoggerPort`, `MetricsPort` and `TracingPort` contracts live in the kernel.

- `StructuredLogger` (pino) — **stderr by default**, because a CLI's stdout is its output and an
  MCP server's stdout carries the JSON-RPC stream. Redaction is by field name at the logger, not
  at each call site. ISO timestamps and `level: "info"` labels, because `level: 30` means nothing
  to anyone reading a log line or writing a filter.
- `OtelTracing` — **`@opentelemetry/api` only, never the SDK.** The API no-ops until a provider
  is registered, which lets the _runtime_ decide how traces are exported: ADOT under AgentCore, a
  collector elsewhere, nothing in a unit test. Bundling an SDK here would make that choice for
  every host and pull an exporter into every process. Enforced by a dependency-cruiser rule.
- `EmfMetrics` — CloudWatch EMF documents as JSON lines, no SDK. Dimensions are capped at 9, so a
  high-cardinality mistake is a dropped dimension rather than a billing incident.

Correlation IDs propagate via `AsyncLocalStorage`, so no layer threads them by hand.

**Where telemetry goes is a composition-root decision.** `EmfMetrics` defaults to stdout — right
for a process whose stdout a CloudWatch agent scrapes — so both `apps/cli` and `apps/mcp-server`
redirect it to stderr, whose stdout already belongs to a report and to a protocol respectively.
Both apps have a test asserting nothing resembling an EMF document reaches stdout.

_Why not folded into `shared`?_ It carries heavy runtime dependencies. Every layer depends
on the **port**; only the composition root binds the **adapter**.

### `packages/aws` — anti-corruption layer

**The only package in the repo permitted to import `@aws-sdk/*`.**

- `CostExplorerGateway` — `GetCostAndUsage`, pagination via `NextPageToken`, SDK errors
  mapped into our taxonomy, retry policy, cost metrics
- `BedrockRuntimeGateway` — `Converse` / `ConverseStream` for Claude Sonnet
- Credential provider chain (env → SSO → task/IRSA role), region resolution

It returns **our** DTOs, never SDK types, so an SDK major version bump cannot ripple outward.
Critically, this package is imported **only** by `packages/mcp/server` — which is precisely
how "the agent never calls AWS directly" becomes a compile-time invariant.

### `packages/kernel` — the Plugin SDK ★

The contract surface a plugin is allowed to see, and nothing more. If it isn't reachable
through `kernel`, a plugin cannot use it.

- **`ports/`** — **all 19 contracts**, grouped by concern: AI (`LLM`, `Embedding`,
  `VectorStore`, `Memory`), data (`Storage`, `Cache`), messaging (`EventBus`,
  `Notification`), scheduling (`Scheduler`), security (`Secrets`, `Authorization`, `Policy`,
  `Audit`), observability (`Logger`, `Metrics`, `Tracing`) and platform (`Clock`,
  `FeatureFlag`, `IdGenerator`). All defined day one; all returning `Result`; all namespaced
  per plugin so one capability cannot read another's state even at runtime.
  Full catalogue: [`./ports.md`](./ports.md).
- **`plugin/`** — `PluginDefinition`, `PluginContext`, `PluginRegistration`, `PluginHost`,
  manifest loading and validation.
- **`adapters/memory/`** — a working in-memory implementation of every port, shipped in
  Milestone 1. This is what makes the whole system runnable and testable before any AWS
  resource exists.

`kernel` must never import an SDK, a cloud provider or a framework — it stays neutral, so the
entire plugin layer is unit-testable with zero credentials. Each port ships a **conformance
test suite** that every future adapter must pass; that is what actually guarantees a DynamoDB
`StoragePort` behaves like the in-memory one, rather than hoping it does.

### `packages/mcp` — the capability boundary

Three deliberate subpath exports:

| Export                    | Contents                                                                                                                                      | May import `aws`? |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `@cloudpilot/mcp/server`  | tool registry, tool definitions (zod → JSON Schema), stdio + Streamable HTTP transports, per-tool authorization hook, audit log of every call | ✅ yes            |
| `@cloudpilot/mcp/client`  | typed client, tool discovery, schema-validated invocation, timeouts, retries                                                                  | ❌ never          |
| `@cloudpilot/mcp/testing` | in-memory transport pair                                                                                                                      | ❌ never          |

MVP tool surface: **`finops.get_cost_and_usage`** — and nothing else. Note the tool is
_defined by the plugin_ and merely _hosted_ by the MCP server; the server has no hard-coded
tool list, it registers whatever the loaded plugins contribute.

_Why a single choke point?_ One place for least-privilege IAM per tool; one place for the
Cost Explorer request budget and cache; one auditable record of every AWS read an agent
performed; and the in-memory transport lets the entire agent be tested with **zero network
and zero AWS credentials**.

### `packages/agent` — the agent kernel _(the extensibility seam)_

Knows nothing about FinOps, cost, or any domain.

- `Agent` interface — `{ id, name, description, capabilities, invoke(input, ctx) }`
- **`AgentRegistry`** — the single thing a new agent must touch
- `ModelProvider` port + Bedrock/Claude Sonnet adapter
- `ToolProvider` — discovers MCP tools via `@cloudpilot/mcp/client` and adapts them into
  Strands `tool()` definitions **automatically**, so agents never hand-wire tools
- **`PromptRegistry`** — loads versioned Markdown prompts from a plugin's `prompts/`
  directory, parses YAML frontmatter (model, temperature, declared variables), validates
  supplied variables and renders the template. **No prompt text ever lives in `.ts`.**
- `Guardrails` — Bedrock Guardrails binding, output schema validation, per-invocation token
  and cost budget
- `AgentRuntimeServer` — implements the AgentCore contract verified against AWS docs:
  `GET /ping` → `{ status: "Healthy" }`, `POST /invocations`, port 8080, graceful shutdown,
  correlation propagation. Framework-agnostic core with an Express adapter.

**Adding an Incident Agent later = a new plugin directory + one manifest line. Zero edits to
any existing package.** That is force #2, satisfied structurally.

### `plugins/finops` — the first business capability

A plugin, not a library. Full anatomy in [`./plugins.md §2`](./plugins.md).

```
plugins/finops/
├── prompts/          weekly-cost-summary.v1.md      ◄── versioned Markdown
└── src/
    ├── plugin.ts     default export: PluginDefinition
    ├── domain/       ServiceCost · CostReport · CostDelta · SpendRanking
    │                 rankServicesBySpend() · computeWeekOverWeekDelta()
    │                 pure functions — tested with zero mocks
    ├── application/  GenerateWeeklyCostReportUseCase
    │                 ports/ CostExplorerPort · SummarizerPort · ReportRendererPort
    ├── infrastructure/  McpCostExplorerAdapter · MarkdownReportRenderer
    │                    StorageReportRepository (via kernel StoragePort)
    ├── agent/        FinOpsAgent implements Agent
    ├── tools/        finops.get_cost_and_usage
    ├── events/       published/ finops.weekly_report.generated.v1
    └── routes/       GET /reports/weekly · POST /reports/generate
```

The agent flow: query Cost Explorer **through MCP** → previous 7 days → group by AWS
service → total → sort descending → render markdown → ask Claude (via a Markdown prompt) for
biggest spend, largest increases, and optimization opportunities → persist via `StoragePort`
→ publish `finops.weekly_report.generated`.

Note the directions: **`finops` depends on `agent` and `kernel`, never the reverse — and on
no other plugin, ever.**

### `packages/ui` — presentational design system

shadcn/ui primitives plus CloudPilot composites: `StatTile`, `CostTrendChart` (Recharts),
`TopServicesTable`, `MarkdownReportViewer`, `InsightCard`, `ChatTranscript`.

**No data fetching. No business logic. No server imports.** Depends only on `types` and
React. This keeps components Storybook-able and prevents the classic "component fetches its
own data" coupling that makes dashboards untestable.

### `apps/web` — Next.js delivery layer

`src/server/container.ts` is the **composition root** — the one file where adapters bind to
ports and plugins are loaded. Plugin routes are served by a single catch-all handler,
`app/api/p/[plugin]/[...path]/route.ts`, written once and never modified per plugin; it
centrally enforces auth, schema validation, correlation IDs and error mapping so a plugin
author cannot forget them. TanStack Query for client cache; server components for first render.

**Auth placeholder** is a real port: `AuthProvider` with a `StubAuthProvider` binding today.
Routes already call `requireSession()`, so introducing Cognito/OIDC later changes one binding
and no call sites.

Pages: Dashboard · Reports · Chat · Settings.
Dashboard cards: Weekly Cost · Top Services · Cost Trend · AI Insights.

---

## 5. Dependency Graph

The full graph and the complete table of enforced rules live in
**[`./plugins.md §8`](./plugins.md)**. The shape in one line:

```
types → shared → {logging, config} → kernel → {aws, mcp, agent} → plugins/* → apps/*
```

Four invariants matter more than the rest:

| Rule                             | Rationale                                                     |
| -------------------------------- | ------------------------------------------------------------- |
| `plugins/*` ✗→ `plugins/*`       | **the central invariant** — capabilities stay independent     |
| platform ✗→ `plugins/*`          | the platform must never know a capability exists              |
| `plugins/*` ✗→ `aws`             | AWS reached only via MCP or an injected, plugin-declared port |
| any ✗→ `@aws-sdk/*` except `aws` | one anti-corruption layer                                     |

A boundary violation **fails the build** via `dependency-cruiser`. Architecture that isn't
enforced decays.

---

## 6. Key Decisions

**D1 — MCP is the only path to AWS operational data.**
Enforced by package boundaries, not documentation. Gives per-tool least-privilege IAM, a
complete audit trail, one place for the Cost Explorer request budget, and fully offline agent tests.
_Previously_ this decision required a carve-out: `agent → aws/bedrock` was allowed because
inference is the agent's substrate rather than a tool. **The `LLMPort` requirement removed
that exception.** `packages/aws` now supplies a `BedrockLLMAdapter implements LLMPort`, and
`packages/agent` consumes only the port. The rule is now absolute: **nothing outside
`packages/aws` imports an AWS SDK, and `packages/agent` never imports `packages/aws` at all.**

**D2 — Manual composition root, not a DI container.**
Constructor injection with typed factory functions; no InversifyJS/tsyringe. Decorators plus
`reflect-metadata` add runtime cost, defeat tree-shaking, and complicate Next.js bundling —
for little gain at this size. Mis-wiring becomes a _compile-time_ type error, which a
container would defer to runtime.

**D3 — `Money` as scaled `bigint`, never `number`.**
Cost Explorer returns up to 10 decimal places as strings. Float accumulation over thousands
of line items produces reports that are quietly wrong — the worst failure mode for a FinOps
product.

**D4 — `types` emits no JavaScript.**
Guarantees an acyclic graph and zero bundle cost for the shared contract layer.

**D5 — Ports live in `application`, not `infrastructure`.**
Dependency Inversion done properly: the consumer owns the interface, the adapter conforms.

**D6 — Cost Explorer responses are cached from day one.**
At $0.01/request, an uncached dashboard refresh loop is a real cost incident. `CachePort`
sits in the MCP server layer (in-memory for MVP, DynamoDB later) with TTL keyed on the
period — safe, because closed historical periods are immutable.

**D7 — Plugins are the unit of capability; the platform never knows they exist.**
`packages/` and `plugins/` are separate top-level trees so the boundary is visible, not
merely documented. The platform is a dependency of plugins and never the reverse.

**D8 — Cross-plugin communication is schema-validated at runtime, not type-checked.**
This is a genuine trade-off, made deliberately. Static typing across a plugin boundary
_requires_ a compile-time import, which is exactly what the architecture forbids. So
producers emit versioned names with opaque payloads and consumers declare their own Zod
schema — the consumer-driven-contract pattern. A mismatch becomes a validated, logged,
metric-emitting rejection instead of a silent `undefined`. See
[`plugins.md §3`](./plugins.md).

**D9 — Plugins are discovered from a manifest, never statically imported by the host.**
`await import(someString)` defeats bundler analysis and breaks the Next.js build, so plain-Node
runtimes use true dynamic import while `apps/web` uses a **generated** import barrel produced
by `turbo run codegen`. The generated file is never hand-edited, so adding a plugin still
modifies zero existing source files. See [`plugins.md §4`](./plugins.md).

**D10 — Prompts are versioned Markdown; a build step compiles them for bundlers.**
The `.md` files are the sole authoring surface and the sole source of truth. Because bundlers
do not ship `.md` and edge runtimes have no `fs`, codegen inlines them into an asset map at
build time. Prompt versions are pinned at call sites (`prompts.get(id, 1)`) because a prompt
change is a _behaviour_ change and must be reviewable, A/B-testable and rollback-able.

**D11 — All 19 capability ports exist before any of them is needed.**
Ship in Milestone 2 with in-memory adapters _where appropriate_ — contracts only where a fake
would be dead code. Retrofitting a port after business logic exists always leaks
implementation details into use cases. Two pay off immediately: `SchedulerPort` makes the
Weekly Cost Report actually weekly, and `MemoryPort` maps onto AgentCore Memory to give the
Chat page continuity — neither requiring the FinOps use case to change. Full catalogue:
[`./ports.md`](./ports.md).

**D12 — `packages/kernel` owns every port contract; everything else is an adapter.**
A refinement forced by the new ports, and a simplification. `LoggerPort`/`MetricsPort` move
out of `packages/logging` (now a pure pino/OTel adapter) and `SecretProvider` moves out of
`packages/config` (now a _consumer_ of `SecretsPort`). One place to look for a contract; one
rule to enforce: **kernel imports no SDK, no cloud provider and no framework.**

**D13 — Plugins name logical models, never vendor model ids.**
`LLMPort` alone would be theatre if `"anthropic.claude-sonnet-4"` string literals leaked
through plugins and prompt frontmatter. A `ModelAlias` layer (`reasoning`, `fast`,
`finops.summarizer`) resolved by configuration is what actually makes swapping providers, or
A/B testing models, a deployment change rather than a code change.

**D14 — `AuthorizationPort` and `PolicyPort` are separate, and both fail closed.**
AuthZ answers _"may this principal invoke this operation?"_ at the transport boundary. Policy
answers _"may this agent action proceed?"_ inside the agent loop, and uniquely can return
**allow-with-obligations** ("allow, but redact account IDs"; "allow, but cap at 50k tokens") —
a shape AuthZ systems cannot express and autonomous agents require. Both default to **deny**;
permissive stubs require a non-production environment _and_ explicit config. A security port
that fails open ships a system that looks secure while enforcing nothing.

**D15 — `AuditPort` is not a logger.**
Logs are operational, sampled and lossy. Audit is a compliance artifact: complete, immutable,
retained, tamper-evident. Conflating them yields either unaffordable log retention or an
unusable audit trail. Every tool call, AWS read, agent decision and policy denial is audited —
which is what makes a Compliance Agent feasible later rather than a rewrite.

**D16 — Plugins contribute transport-neutral Operations, not HTTP routes.**
The previous `RouteDefinition` carried `method` and `path`, leaking HTTP into plugin code and
making CLI or GraphQL exposure impossible without change. It is **withdrawn**. An
`OperationDefinition` declares typed input/output, a handler, and _declarative_ exposure
metadata; `packages/transport` binds it to REST, MCP, CLI or GraphQL. This also dissolves the
false `tools` vs `routes` split — both were the same thing. `OperationContext` deliberately
carries no `req`/`res`, so there is nothing protocol-shaped for an author to reach for.
Validation, authz, policy, tracing and audit run in one shared pipeline for every transport.
See [`./transports.md`](./transports.md).

---

## 7. AWS Well-Architected Alignment

| Pillar                     | How                                                                                                                                                                                                                                       |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Operational Excellence** | Structured JSON logs, correlation IDs, EMF metrics, ADOT tracing into AgentCore observability, IaC-only infrastructure                                                                                                                    |
| **Security**               | Least-privilege IAM per MCP tool, no long-lived keys, `SecretsPort` → SSM/Secrets Manager, fail-closed `AuthorizationPort` + `PolicyPort`, immutable `AuditPort` trail, Bedrock Guardrails, log redaction, single audited AWS access path |
| **Reliability**            | Retry with full jitter, circuit breakers, explicit `Result` error channel, timeouts on every I/O boundary, health checks                                                                                                                  |
| **Performance Efficiency** | Cached Cost Explorer reads, server components for first paint, streaming agent responses                                                                                                                                                  |
| **Cost Optimization**      | Request budgets and caching for the $0.01/call CE API, per-invocation Bedrock token caps, model-tier selection behind `ModelProvider`                                                                                                     |
| **Sustainability**         | Cache-first reads; no polling loops against AWS APIs                                                                                                                                                                                      |

---

## 8. Milestone Plan

| #     | Milestone                                                                                                                                       | Exit Criteria                                                                                 |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| **0** | **Architecture** _(this doc + `plugins.md` + `ports.md` + `transports.md`)_                                                                     | **Approved**                                                                                  |
| 1     | Foundation — pnpm + Turborepo, tooling, `types`, `shared`, `config`, `logging`                                                                  | CI green; `Money`/`retry`/`Result` unit-tested; boundary rules failing the build on violation |
| 2     | **`packages/kernel`** — all 19 port contracts, in-memory adapters, port **conformance test suites**, event bus, plugin runtime, manifest loader | A no-op sample plugin loads, registers and receives every port                                |
| 3     | `packages/aws` — Cost Explorer gateway + **`BedrockLLMAdapter implements LLMPort`**                                                             | Conformance suite passes; integration-tested against mocked SDK                               |
| 4     | `packages/mcp` + **`packages/transport`** — MCP protocol, plus Operation → REST/MCP/CLI binding                                                 | One operation reachable over all three transports from a single definition                    |
| 5     | `packages/agent` — Agent iface, registry, Strands over `LLMPort`, **PromptRegistry + Markdown loader**, AgentCore runtime                       | `/ping` + `/invocations` conformance-tested; prompt rendering golden-tested                   |
| 6     | `plugins/finops` + `apps/cli` + `apps/mcp-server` — **MVP vertical slice**                                                                      | `pnpm report:weekly` prints markdown + AI summary                                             |
| 6.5   | `packages/config` + `packages/logging` restored; metadata-driven `WidgetRegistry` in the kernel                                                 | Both apps run on validated config + real observability; widgets resolve by permission/layout  |
| 7     | `packages/ui` — design system, component per widget **category**, story → DOM test → screenshot chain                                           | Every category rendered in isolation with a committed pixel baseline                          |
| 8     | `apps/web` — Dashboard, Reports, Chat, Settings, auth placeholder, plugin catch-all                                                             | MVP UI complete; FinOps cards render from JSON descriptors                                    |
| 9     | `terraform/` — IAM, Bedrock, AgentCore, observability + production port adapters                                                                | `terraform plan` clean per env                                                                |
| 10    | `.github/` CI/CD, ADRs, runbooks                                                                                                                | Release pipeline green                                                                        |

Milestone 2 is load-bearing: ports and the plugin runtime are foundational and cannot be
retrofitted once business logic exists. Everything after it gets _simpler_, because plugins
compose rather than integrate.

Milestone 6 is the first point at which the product does something real end-to-end. Each
milestone is a working, tested increment — never a scaffold awaiting a later pass.

### Architecture acceptance tests

These are CI fixtures, not aspirations. Each makes a claim falsifiable:

1. **Plugin isolation** — adding a second plugin requires only a new directory and one line in
   `cloudpilot.plugins.json`. Proven by a throwaway `plugins/example` from Milestone 2 onward.
2. **Transport independence** — one `OperationDefinition` is exercised over REST, MCP and CLI
   by the same test, asserting identical results (Milestone 4).
3. **Provider agnosticism** — the FinOps agent runs end-to-end against `FakeLLM` with no
   credentials, and switching `ModelAlias` targets changes no plugin source (Milestone 6).
4. **Port substitutability** — every adapter, in-memory or production, passes the same
   per-port conformance suite (Milestone 2 onward).
