# CloudPilot AI — Transport Independence

> **Status:** Approved (Milestone 0 complete)
> Companion to [`./plugins.md`](./plugins.md)

---

## 1. The Requirement and What It Breaks

> _Plugins must never import Next.js, React or any frontend framework. The platform must
> expose the same plugin through REST, MCP, CLI and future GraphQL without changing plugin code._

This **invalidates the `RouteDefinition` contract** from the previous revision:

```ts
// ✗ REJECTED — leaks HTTP into plugin code
interface RouteDefinition {
  readonly method: 'GET' | 'POST';
  readonly path: string;
}
```

`method` and `path` are HTTP concepts. A plugin declaring them is coupled to HTTP, and could
never be exposed over CLI or GraphQL without change. It also created a false split: `tools`
(for MCP) and `routes` (for HTTP) were two names for the same thing — a callable unit of
plugin behaviour.

---

## 2. The Operation — One Contract, Many Transports

Plugins contribute **Operations**. An Operation is transport-neutral: typed input, typed
output, a handler, and _declarative_ metadata describing how each transport should surface it.

```ts
export interface OperationDefinition<I = unknown, O = unknown> {
  readonly id: OperationId; // 'finops.reports.weekly.get' — stable, namespaced
  readonly summary: string; // also the MCP tool description shown to the LLM
  readonly kind: 'query' | 'command'; // safe/idempotent vs mutating

  readonly input: ZodType<I>;
  readonly output: ZodType<O>;

  readonly auth: AuthRequirement; // enforced centrally via AuthorizationPort
  readonly policy?: PolicyRequirement; // enforced centrally via PolicyPort

  readonly exposure: TransportExposure; // declarative — NOT transport code

  handle(input: I, ctx: OperationContext): Promise<Result<O>>;
}

export interface OperationContext {
  readonly principal: Principal;
  readonly correlationId: string;
  readonly locale?: string;
  readonly deadline?: Iso8601DateTime;
  // deliberately absent: req, res, headers, cookies, NextRequest, socket
}
```

`OperationContext` carrying no protocol object is what makes the guarantee real rather than
aspirational. There is nothing HTTP-shaped for a plugin author to reach for.

### Declarative exposure

```ts
export interface TransportExposure {
  readonly mcp?: { toolName: string; readOnlyHint: boolean; destructiveHint?: boolean };
  readonly rest?: { method: HttpMethod; path: string }; // a HINT to the adapter
  readonly cli?: { command: string; aliases?: readonly string[] };
  readonly graphql?: { operation: 'query' | 'mutation'; name: string };
}
```

This is **metadata, not code**. The plugin names how it wishes to appear; the platform's
transport adapters do the binding. Omitting a transport means the operation is simply not
exposed there — which is how `finops.get_cost_and_usage` stays MCP-only (agents call it)
while `finops.reports.weekly.get` reaches REST, CLI and GraphQL (the UI and humans call it).

Defaults derive from `kind` when a hint is absent: `query` → `GET`/GraphQL query,
`command` → `POST`/GraphQL mutation.

---

## 3. Transport Adapters

New platform package: **`packages/transport`** — binds Operations to protocols. It depends on
`kernel` (for the contracts) and `mcp` (for the protocol implementation).

```
packages/transport/
├── http/      OperationDefinition → REST; request parsing, status mapping, problem+json errors
├── mcp/       OperationDefinition → MCP tool; Zod → JSON Schema; annotations
├── cli/       OperationDefinition → command; Zod → argv flags; table/JSON rendering
└── graphql/   [later] Zod → GraphQL SDL; resolvers
```

Every adapter runs the same pipeline, written **once**, so no plugin author can omit a step:

```
inbound → decode → validate(input schema) → authenticate → AuthorizationPort.can()
        → PolicyPort.evaluate() → TracingPort.withSpan → handle()
        → validate(output schema) → AuditPort.record() → MetricsPort → encode → outbound
```

Centralising this is the real payoff. Auth, policy, audit, tracing and validation are
_structurally impossible_ to forget, and they behave identically whether a request arrived
over REST, MCP, CLI or GraphQL.

### Schema reuse

Zod is the single source of truth. Each adapter derives its surface from the same schema:
JSON Schema for MCP tools, OpenAPI for REST, argv flags plus `--help` for CLI, and SDL for
GraphQL. Write the schema once; four transports stay in sync automatically.

---

## 4. The MCP Boundary Is Preserved

Operations exposed over MCP become tools, but the invariant from
[`plugins.md §9`](./plugins.md) is unchanged: a plugin still holds an MCP **client**
(`ctx.tools`), never a server. The `apps/mcp-server` process — which holds the only AWS
credentials — hosts the tools. An agent calling `finops.get_cost_and_usage` still crosses a
real process boundary into the only component permitted to talk to AWS.

---

## 5. UI Without React in Plugins

A FinOps dashboard needs FinOps-specific cards, yet plugins cannot import React. Nor can
`apps/web` hard-code each plugin's widgets — that would modify an existing package every time
an agent is added, violating the core requirement.

Plugins therefore contribute **declarative widget descriptors**: pure metadata, zero framework.

```ts
export interface WidgetDescriptor {
  readonly id: string; // stable; appears in persisted user layouts
  readonly version: number; // bumped when the data contract changes
  readonly title: string;
  readonly description: string; // what a widget picker shows
  readonly category: 'metric' | 'table' | 'chart' | 'narrative' | 'document' | 'timeline';
  readonly permissions: readonly string[]; // every one required, not any
  readonly supportedLayouts: readonly ('compact' | 'standard' | 'wide' | 'full')[];
  readonly supportedThemes: readonly ('light' | 'dark')[];
  readonly slot: 'dashboard' | 'reports' | 'settings' | 'chat';
  readonly operationId: OperationId; // where the widget gets its data
  readonly params?: Readonly<Record<string, JsonValue>>;
  readonly order?: number;
  readonly refreshIntervalSeconds?: number;
}
```

A descriptor names a **category**, not a component. `packages/ui` binds one React component per
category; `apps/web` renders what the registry resolves, calling the referenced operation through
TanStack Query.

### Why `WidgetRegistry` lives in the kernel

Resolution — _which widgets, for whom, at what size and theme_ — is a **server-side** decision.
`WidgetRegistry.resolve()` omits a widget the viewer lacks permission for entirely, rather than
rendering an errored tile: a tile that fails visibly would itself disclose that the capability
exists. That filtering has to run in the BFF, before any descriptor reaches the browser, so the
registry cannot live in a package that only runs client-side.

`packages/ui` keeps the half that is genuinely presentational: the component per category, the
layout grid, the loading and empty states.

The registry also answers two questions a host needs before rendering anything:
`requiredPermissions()` (resolve every grant in one authorization call, not one per widget) and
`operationsFor(query)` (prefetch the deduplicated set of operations the resolved widgets will
call).

FinOps' dashboard cards — Weekly Cost, Top Services, Cost Trend, AI Insights — plus its weekly
report document are five `WidgetDescriptor` entries. **An Incident Agent adding dashboard cards
later touches no file in `apps/web` or `packages/ui`**, provided its widgets fit an existing
category.

### The honest limit

This covers dashboards, reports and settings — the composable, data-driven surfaces, which is
the overwhelming majority. A plugin needing a genuinely bespoke interactive surface has two
options, in order of preference:

1. Contribute a new **generic** category to `packages/ui` (reusable by every plugin), or
2. Ship a separate frontend package that `apps/web` lazy-loads — explicitly outside the
   plugin boundary and outside the zero-modification guarantee.

Claiming otherwise would be overselling: fully arbitrary UI cannot come from framework-free
JSON. Nothing in the MVP requires option 2.

---

## 6. Updated `PluginRegistration`

```ts
export interface PluginRegistration {
  readonly agents: readonly Agent[];
  readonly operations: readonly OperationDefinition[]; // ◄── replaces tools + routes
  readonly subscriptions: readonly EventSubscription<unknown>[];
  readonly schedules: readonly ScheduleDefinition[];
  readonly ui: readonly WidgetDescriptor[];
}
```

`tools` and `routes` are gone, unified into `operations`. One definition, exposed anywhere.

---

## 7. Enforcement

Build-failing `dependency-cruiser` and ESLint rules:

| Rule                                                             | Rationale                                              |
| ---------------------------------------------------------------- | ------------------------------------------------------ |
| `plugins/*` ✗→ `react`, `react-dom`, `next`                      | plugins are framework-free                             |
| `plugins/*` ✗→ `express`, `@modelcontextprotocol/sdk`, `graphql` | plugins are transport-free                             |
| `plugins/*` ✗→ `packages/transport`                              | plugins declare exposure; they never bind it           |
| `plugins/*` ✗→ `packages/ui`                                     | UI contributions are JSON descriptors                  |
| `packages/transport` ✗→ `plugins/*`                              | adapters are generic; they never special-case a plugin |

A plugin's `package.json` `dependencies` are additionally lint-checked against an allow-list:
`@cloudpilot/{kernel,agent,cloud,shared,types}` and `zod`. Nothing else may appear.
(`cloud` holds provider-neutral contracts only; `aws` remains forbidden.)

That last rule is the one that makes framework-agnosticism durable — a reviewer forgetting to
check an import is inevitable; a failing build is not.
