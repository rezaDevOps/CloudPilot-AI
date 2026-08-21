# Milestone 8 — `apps/web`

> **Status: Approved and implemented (Milestone 8 complete).**
>
> Companion to [`./README.md`](./README.md), [`./plugins.md`](./plugins.md),
> [`./ports.md`](./ports.md), [`./transports.md`](./transports.md) and [`./ui.md`](./ui.md).

---

## 0. What changed during implementation

Four things were found while building that the proposal did not anticipate. Each is recorded here
because each was a defect a test caught, and the reasoning is worth more than the fix.

**`RenderedWidget.descriptor` was leaking the authorization model.** It embedded the whole
`WidgetDescriptor`, which carries `permissions`, `operationId` and `params`. `PublicWidgetDescriptor`
now narrows it — an **allow-list, not an `Omit`**, so a field added to the descriptor tomorrow stays
server-side by default, and the schema is `.strict()` so an extra key is a rejection.

**Every workspace-to-workspace boundary rule was passing vacuously.** dependency-cruiser's global
`exclude: ['/dist/']` dropped the edge entirely once a target package had been built — and since
`typecheck` depends on `^build`, that was always. `/dist/` moved to `doNotFollow` and the entry
globs now target `src`, so an emitted file is matchable as a dependency without being a starting
point. Every rule is re-verified with `dist` present.

**`'strict-dynamic'` broke hydration.** It tells a browser to ignore host allowlists entirely, which
blocked the framework's own module entry: the page server-rendered correctly and never came alive.
Every script here is same-origin, so `'self'` plus a nonce is both accurate and enforceable.

**Recharts' `ResponsiveContainer` measured zero inside a flex card**, so the chart rendered as an
empty box. `ChartWidget` now measures its own container. A full-page screenshot caught it; no jsdom
test could, because jsdom has no layout to measure.

---

## 0b. Gap analysis — the four found before implementation

Four things the brief assumes are not true of the repository today. Each changes the plan, and
three of them require small changes **below** `apps/web`. None adds business functionality.

### G1 — `AuthenticationPort` does not exist

The kernel defines twenty ports. `AuthorizationPort` (_may this principal do this?_) exists;
authentication (_who is this?_) does not. Every entry point so far hard-coded a `Principal` —
`CLI_PRINCIPAL` in `apps/cli`, `MCP_PRINCIPAL` in `apps/mcp-server` — which is correct for a
process invoked by a trusted operator and wrong for one invoked by a browser.

**Proposal:** add `AuthenticationPort` to `packages/kernel/src/ports/security.ts`, beside the
authorization ports it belongs with, plus a `LocalDevAuthentication` adapter. This is the port the
brief intends; it simply has to be created before it can be used.

### G2 — the weekly report DTO cannot feed three of the five widgets

`weeklyReportOutput` is `{ period, currency, total, serviceCount, containsEstimates, markdown,
summary?, promptVersion? }`. It carries **no per-service rows and no deltas**. The FinOps
projection functions built in M7 take a `CostReport` — a domain object that never crosses the
operation boundary. So `finops.top-services` (table), `finops.cost-trend` (chart) and the
week-over-week delta on `finops.weekly-cost` have no data to project from.

**Proposal:** widen `weeklyReportOutput` with `services: readonly { service, cost, share, rank }[]`
and `deltas: readonly { service, previous, current, change, isNew }[]`, all as **display-neutral
strings** produced by `Money.toDecimalString()`.

This is not new business functionality. The domain already computes both arrays; the Markdown
renderer already prints them. The DTO simply stops throwing them away. It also makes the REST
operation useful to any client rather than only to one that can parse Markdown.

### G3 — the projection cannot live in `apps/web`

`apps/web` must never import a plugin. The projection from operation output to `WidgetContent` is
domain knowledge — it decides that rising spend is `sentiment: 'negative'` and that `$412.60` is
how this tenant sees money. It therefore cannot live in the BFF, and cannot live in
`packages/ui`, and cannot live in the kernel, which knows nothing about cost.

**Proposal:** plugins _deliver_ their projections through the registration they already return.
`PluginRegistration` gains `projections?: readonly WidgetProjection[]`, where a projection is
`{ widgetId, project(output: unknown): Result<WidgetContent, CloudPilotError> }`. The kernel holds
them in a registry beside the descriptors; the BFF looks one up by widget id and never learns what
FinOps is.

This is the same mechanism as every other plugin contribution — data and a function, handed
upward, with no compile-time edge from the platform to the plugin.

### G4 — `RenderedWidget` cannot carry a correlation id

The brief requires a failed widget to expose a correlation id and nothing else. `RenderedWidget`
has `status`, `message` and no field for it.

**Proposal:** add `correlationId?: string` to `RenderedWidget`. It is safe to disclose — a UUID we
generated — and it is the only thread between what a user can see and what an operator can find.

### G5 — nothing carries a tenant

`Principal.tenantId?: string` and `ResourceRef.tenantId?: string` already exist, so the seam was
anticipated, but no `TenantContext` type exists and neither `DispatchRequest` nor
`OperationContext` can carry one.

**Proposal:** `TenantContext` in `packages/types`, `TenantResolverPort` in the kernel, and an
optional `tenant` on `DispatchRequest` and `OperationContext`. Plugins may ignore it today; the
boundary exists so that adding a second tenant later is a resolver change, not a redesign.

---

## 0c. The production runtime — and why it needs a file

`vite build` emits `dist/server/server.js`, whose default export is a **Web-standard fetch
handler** — `{ fetch(Request): Response }` — and nothing else. It does not listen on a port, and it
returns 404 for `/assets/*`.

That is the correct output for the platforms TanStack Start targets. Cloudflare, Deno, Bun, Vercel
and Netlify all consume a fetch handler natively and serve the client bundle from their own CDN.
**Node is the one runtime that does neither.** This version of `@tanstack/react-start` (1.168) has
no server preset or `target` option that would generate a Node listener — the plugin's option schema
has no such field.

So a Node deployment needs an entry that does two things and no others:

1. runs the fetch handler on `node:http` — via `srvx`, which is the framework's own transitive
   dependency, now declared directly because we depend on it deliberately;
2. serves `dist/client`, with path-traversal containment, correct content types, `nosniff`, and
   immutable caching for Vite's fingerprinted assets.

`apps/web/serve.mjs` is that entry and is deliberately the whole of it. **It contains no application
behaviour** — no routing, no authentication, no tenant resolution, no widget logic. Every request
that is not a file on disk goes to the built application unchanged, so SSR, the BFF, the composition
root, the security middleware and the CSP nonce are exactly what a deployment runs. Adopting a
platform preset later deletes this file and changes nothing above it.

It is plain JavaScript on purpose: a production launcher that needs its own build step is a launcher
that can fail to build.

**The browser suites run against this, not the dev server.** `test:visual` and `test:e2e` both run
`vite build` first. Beyond fidelity — the dev server transforms modules on demand, so the first page
load of a run does more work than the rest — it made the suite about fifteen times faster and
removed the last source of timing variance.

Configuration stays offline while the _build_ is production: sample data, a scripted model, local
authentication, no AWS credentials, no network, no Bedrock. That separation is the point — it is the
shipped artefact under test, with the deterministic adapters bound.

**Runtime requirement:** Node 22+ (`Request`, `Response`, `ReadableStream` and `Readable.toWeb` as
globals). Pinned in CI and in `.nvmrc`.

---

## 1. Architecture overview

`apps/web` is a **composition root and a transport adapter**. It is not an application layer. Every
line in it belongs to one of six jobs:

| Job                 | Why it is here and not below                                   |
| ------------------- | -------------------------------------------------------------- |
| Decode the request  | Framework request objects are framework-specific by definition |
| Authenticate        | Needs cookies, headers and redirects — all HTTP                |
| Resolve the tenant  | Depends on the authenticated principal                         |
| Invoke operations   | Through the existing dispatcher; no new pipeline               |
| Render              | React is a delivery concern                                    |
| Encode the response | HTTP status, headers, streaming                                |

Everything else already exists and is reused unchanged:

```
apps/web  ──▶ packages/transport   dispatch pipeline, HTTP binding, slot resolution
          ──▶ packages/kernel      ports, WidgetRegistry, plugin runtime
          ──▶ packages/ui          rendering
          ──▶ packages/config      validated configuration
          ──▶ packages/logging     logger, tracing, metrics, correlation
          ──▶ packages/types       contracts

                    composition root only, never routes or components:
          ──▶ plugins/finops       the capability being exposed
          ──▶ packages/aws         only if the live data source is selected
```

The **one new platform capability** is slot resolution: turning "this viewer, this slot" into
`RenderedWidget[]`. It is generic — no FinOps in it — so it belongs in `packages/transport` beside
the dispatch pipeline it drives, not in `apps/web` where it would be a second application layer.

---

## 2. Dependency graph

```
                                  Browser
                                     │  HTML + hydration only
                                     │  no credentials · no permissions · no SDK
        ─────────────────────────────┼──────────────────────────────  trust boundary
                                     ▼
                            ┌──────────────────┐
                            │     apps/web     │   BFF: decode · authn · tenant · encode
                            └────────┬─────────┘
                     ┌───────────────┼────────────────┐
                     ▼               ▼                ▼
             packages/ui     packages/transport   packages/config
             (render)        ├─ OperationDispatcher   packages/logging
                             ├─ createHttpHandler
                             └─ SlotResolver  ◀── new
                                     │
                                     ▼
                             packages/kernel
                             ├─ AuthenticationPort   ◀── new
                             ├─ TenantResolverPort   ◀── new
                             ├─ AuthorizationPort · PolicyPort · AuditPort
                             ├─ WidgetRegistry + WidgetProjectionRegistry ◀── new
                             └─ CachePort
                                     │
                                     ▼
                              plugins/finops
                              ├─ operations (unchanged pipeline)
                              └─ projections ◀── new, plugin-owned
                                     │
                                     ▼
                        CostDataPort · LLMPort · ToolClientPort
                                     │
                            ┌────────┴────────┐
                            ▼                 ▼
                     packages/mcp       packages/aws
```

Edges that must not exist, and are enforced in §14: browser → AWS, browser → MCP, browser →
AgentCore, `apps/web` routes → plugins, `packages/ui` → `apps/web`, `plugins/*` → `apps/web`.

---

## 3. Folder tree

```
apps/web/
├── package.json
├── vite.config.ts                    framework config — the only build tooling here
├── tsconfig.json · eslint.config.mjs · vitest.config.ts · playwright.config.ts
│
├── src/
│   ├── server/                       ── SERVER ONLY. Never reachable from the client graph.
│   │   ├── composition/
│   │   │   ├── container.ts          THE composition root. The only file that imports a plugin.
│   │   │   ├── observability.ts      logger · metrics · tracing from PlatformConfig
│   │   │   └── security.ts           authn + tenant + authz + policy bindings
│   │   ├── auth/
│   │   │   ├── local-dev.ts          LocalDevAuthentication — refuses to bind in production
│   │   │   └── session.ts            signed cookie read/write; no vendor SDK
│   │   ├── tenant/
│   │   │   └── single-tenant.ts      the local TenantResolverPort adapter
│   │   └── request-context.ts        correlation id · principal · tenant, per request
│   │
│   ├── routes/                       ── FRAMEWORK. File-based routing.
│   │   ├── __root.tsx                app-level error boundary + ThemeProvider
│   │   ├── index.tsx                 redirect to /dashboard
│   │   ├── dashboard.tsx             loader → RenderedSlot; renders <WidgetGrid>
│   │   ├── reports.tsx               the document slot
│   │   ├── settings.tsx              read-only: config summary, tenant, no secrets
│   │   └── api/
│   │       └── $.ts                  catch-all → createHttpHandler. Zero business handlers.
│   │
│   ├── components/                   ── thin. Everything visual lives in packages/ui.
│   │   ├── app-shell.tsx             nav, header, theme application
│   │   ├── page-error.tsx            page-level boundary
│   │   └── widget-boundary.tsx       widget-level React boundary (belt to the BFF's braces)
│   │
│   └── styles.css                    imports @cloudpilot/ui/styles.css
│
└── tests/
    ├── unit/                         session · tenant · error mapping · request context
    ├── integration/                  loader → SlotResolver → dispatcher → plugin
    ├── security/                     the acceptance criteria, as executable assertions
    └── e2e/                          Playwright, against sample data
```

**Rules the tree encodes.** `src/server/**` is server-only and is the sole place a plugin,
`packages/aws` or a secret may appear. `src/routes/**` and `src/components/**` render and may
import `@cloudpilot/ui` and `@cloudpilot/types` — nothing else from the platform. A route reaches
the server only through a loader or a server function, never by importing `src/server/**` into a
component module.

---

## 4. Request lifecycle

```
GET /dashboard
 │
 ├─ 1  correlation id      reuse x-correlation-id, else mint UUIDv7
 │                         withCorrelation(...) wraps everything below
 ├─ 2  authenticate        AuthenticationPort.authenticate(neutral request)
 │                         → Principal | UNAUTHENTICATED → 302 /signin
 ├─ 3  resolve tenant      TenantResolverPort.resolve(principal) → TenantContext
 ├─ 4  resolve widgets     WidgetRegistry.resolve({ slot, layout, theme, grantedPermissions })
 │                         permission filtering happens HERE, server-side
 ├─ 5  plan                group resolved widgets by (operationId, canonical params)
 │                         5 widgets → 3 distinct dispatches
 ├─ 6  dispatch            OperationDispatcher.dispatch(...) per distinct plan entry
 │                         validate → authz → policy → trace → handle → validate → audit → measure
 ├─ 7  project             WidgetProjectionRegistry lookup → WidgetContent
 ├─ 8  assemble            RenderedWidget[] — status, layout, content | message + correlationId
 ├─ 9  render              SSR <WidgetGrid slot={...} />
 └─ 10 respond             HTML + x-correlation-id header
```

Steps 4–8 are `SlotResolver` in `packages/transport`. Steps 1–3, 9 and 10 are `apps/web`. Nothing
in the list is FinOps-aware.

---

## 5. Authentication flow

```
Browser ──cookie──▶ apps/web ──▶ AuthenticationPort ──▶ Principal
                                       │
                                       ├─ LocalDevAuthentication   (M8)
                                       └─ Cognito · Auth0 · Entra  (later adapters)
```

**Server-side, always.** The browser sends a signed, `HttpOnly`, `SameSite=Lax` session cookie and
nothing else. A `Principal` is never accepted from the client: the request is authenticated on
every load, and the cookie carries a session identifier rather than claims. A client-supplied role
list would be a self-service privilege escalation.

`LocalDevAuthentication` returns a fixed principal with a configurable role set and **refuses to
bind when `NODE_ENV=production`**. That guard already exists and is already tested:
`loadConfig` rejects `allowInsecureLocalAuth` in production, so the unsafe adapter is unreachable
there by construction rather than by discipline.

No vendor SDK enters the tree. A future Cognito adapter implements the same port in
`src/server/auth/` and the composition root binds it; no route, component or plugin changes.

---

## 6. Tenant flow

```
User ──▶ Tenant ──▶ Cloud Account(s) ──▶ Provider ──▶ Plugin
```

```ts
// packages/types
interface CloudAccountRef {
  readonly provider: ProviderId; // AWS | AZURE | GCP — already exists
  readonly accountId: string;
  readonly displayName: string;
  readonly regions: readonly string[];
}

interface TenantContext {
  readonly tenantId: string;
  readonly displayName: string;
  readonly accounts: readonly CloudAccountRef[];
  readonly defaultAccountId: string;
}
```

`TenantResolverPort.resolve(principal)` lives in the kernel. `SingleTenantResolver` returns one
tenant built from `PlatformConfig` — enough for M8, and the shape is already plural so the second
tenant is data rather than a redesign.

`TenantContext` flows into `OperationContext`, so a plugin _can_ scope a query by account today.
FinOps will not, because it does not yet accept an account parameter, and making it do so would be
new business functionality. **The boundary is established; multi-tenancy is not implemented.** That
is the explicit instruction, and the distinction matters: the cache key (§12) is already
tenant-scoped, so turning on a second tenant cannot leak across the boundary.

---

## 7. Widget resolution flow

```
plugins/finops
   │  dashboardContributions(): WidgetDescriptor[]      pure data
   │  projections(): WidgetProjection[]                 pure functions
   ▼
WidgetRegistry.registerAll(...)  +  WidgetProjectionRegistry.registerAll(...)
   ▼
resolve({ slot, layout, theme, grantedPermissions })
   │  drops every widget the viewer may not see — omitted, never errored
   ▼
plan: group by (operationId, canonicalParams)
   ▼
dispatch each distinct entry once      ← the dedup that makes 5 widgets 3 calls
   ▼
project per widget                     ← plugin-owned; BFF never learns what a cost is
   ▼
RenderedWidget[]  →  browser
```

A viewer without `finops.reports.read` receives a payload in which the widget **does not appear at
all** — no id, no title, no operation id, no empty tile. The absence is the security property; an
errored tile would disclose that the capability exists.

`RenderedWidget` remains structurally incapable of expressing a permission. §13 keeps a test that
fails if the field is ever added.

---

## 8. Error-handling flow

Three levels, each catching what the one below cannot.

| Level      | Catches                            | Result                                                                        |
| ---------- | ---------------------------------- | ----------------------------------------------------------------------------- |
| **Widget** | one operation failing, in the BFF  | that tile shows `status: 'error'`; the rest of the dashboard renders normally |
| **Page**   | a render throwing during hydration | that route shows a retry surface; the shell survives                          |
| **App**    | anything above                     | a full-page error with a correlation id                                       |

The widget level is where the requirement actually lives, and it is **BFF-side, not React-side**:
`SlotResolver` catches a failed dispatch per plan entry and converts it through the existing
`toProblemDetails`, which already denies context by default, substitutes a safe title, and attaches
the correlation id. A failure becomes:

```ts
{ status: 'error', message: 'This data could not be loaded.', correlationId: '019f…' }
```

Never an ARN, a bucket, a table, a stack or an upstream message — `toProblemDetails` was built for
exactly this and is already tested. `widget-boundary.tsx` is a React boundary for the residual case
of a render-time throw; it is a second line of defence, not the primary one.

```
Dashboard
├── Weekly Cost   ready
├── Cost Trend    ready
├── Top Services  ready
└── AI Insights   error · "This data could not be loaded." · 019f-…
```

---

## 9. Data-fetching strategy

**Decision: server-side resolution, no client fetching in M8.**

| Option                        | Verdict for M8 | Reasoning                                                                                                               |
| ----------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| SSR via route loader          | **chosen**     | The BFF already has the principal, tenant and registry; resolving there is one hop and leaks nothing                    |
| React Server Components       | rejected       | Would require `'use client'` in `packages/ui`, coupling the design system to one framework (ADR-3)                      |
| Client fetch + TanStack Query | deferred       | Nothing in the MVP changes without a navigation. Adding it now buys a loading state and an auth surface we do not need  |
| API routes for the page       | rejected       | An HTTP hop from the server to itself, with serialisation and a second authentication, to reach code already in process |
| Server functions              | later          | The right tool for a per-widget refresh; not needed until `refreshIntervalSeconds` is honoured                          |

The browser receives an **already-resolved dashboard model**, which is what the brief asks for and
what makes every acceptance criterion easy to hold: there is no client-side data path to secure.

The catch-all `api/$.ts` still ships (Phase 4) because it is the HTTP adapter the architecture
promises, and because it demonstrates a property worth demonstrating: it mounts
`registry.forTransport('rest')`, so `finops.cost.get_and_usage` — MCP-only, credential-adjacent —
is **structurally absent** from the web surface. The dashboard does not use it.

---

## 10. SSR and client components

TanStack Start SSRs the route and hydrates. There is no server/client component split to manage,
which is the point: `packages/ui` stays plain React with no framework directives.

| Concern            | Position                                                                                                                                                        |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hydration          | Whole page. Widget content is static per load; nothing re-fetches                                                                                               |
| Recharts           | Renders in the browser only — Recharts 3 has no SSR path (proven in M7). It hydrates into a container reserved at the layout's `chartHeight`, so nothing shifts |
| Bundle             | `@cloudpilot/ui` + React + Recharts. Recharts dominates; it is lazily imported by the chart component so a dashboard with no chart never downloads it           |
| Server-only safety | `src/server/**` is unreachable from the client graph, enforced in §14 and by the framework's server boundary                                                    |

---

## 11. Security boundaries

| #   | Boundary                               | Mechanism                                                                                                                              |
| --- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Browser never reaches AWS              | No SDK in the client graph; dep-cruiser rule; CSP `connect-src 'self'`                                                                 |
| 2   | Browser never receives credentials     | Credentials live in `packages/aws`, bound in the composition root; security test asserts no `AKIA`/`ASIA`/`aws_secret` in any response |
| 3   | Browser never receives permissions     | `RenderedWidget` has no such field; schema test forbids adding one                                                                     |
| 4   | Browser never authorizes               | `packages/ui` purity suite already bans permission identifiers                                                                         |
| 5   | Browser never reaches MCP or AgentCore | Neither is in the client graph; dep-cruiser rule                                                                                       |
| 6   | Routes never import a plugin           | dep-cruiser: only `src/server/composition/**` may                                                                                      |
| 7   | Client never imports server code       | dep-cruiser: `routes`/`components` ↛ `src/server/**`                                                                                   |
| 8   | Session cookie                         | `HttpOnly`, `Secure`, `SameSite=Lax`, signed with a `SecretsPort` secret                                                               |
| 9   | Response headers                       | CSP, `X-Content-Type-Options`, `Referrer-Policy`, no `Server`                                                                          |

---

## 12. Caching strategy

Cost Explorer bills **$0.01 per request**. A dashboard that resolves five widgets on every load,
for every user, is a metered cost — which is why `CachePort` was specified in M2 with exactly this
case in its doc comment.

**What is cached:** the **operation output DTO**, at `SlotResolver`, for `kind: 'query'` operations
only. Not the `RenderedWidget` — caching view models means a design change requires a cache flush,
and projection is microseconds.

| Aspect             | Decision                                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Key                | `op:v1:{tenantId}:{provider}:{accountId}:{operationId}:{sha256(canonical params)}`                                                                           |
| TTL                | 900s. Cost Explorer refreshes on the order of hours; 15 minutes is well inside the staleness the data already has, and cuts a refresh loop from 5 calls to 0 |
| Invalidation       | TTL only, plus `invalidatePrefix('op:v1:{tenantId}:')` for an explicit refresh                                                                               |
| Tenant isolation   | Tenant id is in the key, before anything else — a prefix invalidation cannot cross tenants                                                                   |
| Provider isolation | Provider and account in the key; the same query against two accounts is two entries                                                                          |
| Adapter            | `InMemoryCache` for M8. Multi-instance deployment needs a shared adapter; that is a binding change                                                           |
| Stampedes          | `CachePort.getOrSet` coalesces concurrent callers onto one load — already in the contract                                                                    |

**The constraint to remember:** this cache is keyed by tenant, not by principal. It is safe only
while an operation's output depends on the tenant and not on who asked. That is true today.
If a capability ever makes output principal-dependent, the key must grow or that operation must opt
out — recorded as ADR-5 so it is a decision rather than an accident.

Widget _resolution_ is not cached: it is a filter over an in-memory array, and caching it would
mean caching an authorization outcome.

---

## 13. Testing strategy

**Unit** — session encode/decode and tamper rejection; `LocalDevAuthentication` refusing to bind in
production; tenant resolution; error mapping producing no internals; request-context correlation
propagation; the dedup planner collapsing five widgets into three dispatches.

**Integration** — loader → `SlotResolver` → dispatcher → plugin → sample gateway, with no browser.
Asserts the full slice returns five ready widgets and that exactly three dispatches occurred.

**Security** — the acceptance criteria as executable assertions:

1. An unauthenticated request is rejected before dispatch.
2. A principal without `finops.reports.read` receives a payload where the widget **does not appear**
   — asserted by searching the serialised response for the widget id.
3. No serialised `RenderedWidget` contains `permissions`, `grantedPermissions` or `roles`.
4. No response body matches `AKIA|ASIA|aws_secret_access_key|BEGIN .* PRIVATE KEY`.
5. A forced infrastructure failure yields prose plus a correlation id, and no ARN, bucket, table or
   stack — asserted by regex over the whole response.
6. The rendered HTML contains no AWS account id.

**E2E (Playwright, sample data)** — the six scenarios in the brief, plus the widget-failure case
driven by a composition-root switch that makes one operation fail deterministically.

**Visual** — the existing M7 suite already covers every widget state. `apps/web` adds one full-page
dashboard baseline, generated in the pinned Linux container by the same
`pnpm test:visual:linux:update` command.

---

## 14. New dependency-cruiser rules

Each verified by planting a deliberate violation before it is considered done — the standing
practice since two rules were found silently dead in M3.

| Rule                              | From → To                                                                                |
| --------------------------------- | ---------------------------------------------------------------------------------------- |
| `web-routes-never-import-plugins` | `apps/web/src/**`, not `src/server/composition/**` → `plugins/*`, `@cloudpilot/plugin-*` |
| `web-never-imports-aws`           | `apps/web/**` → `packages/aws`, `@cloudpilot/aws` — except the composition root          |
| `web-never-imports-mcp-internals` | `apps/web/**` → `@cloudpilot/mcp/server`, `@modelcontextprotocol/*`                      |
| `web-client-never-imports-server` | `apps/web/src/{routes,components}/**` → `apps/web/src/server/**`                         |
| `nothing-imports-web`             | `packages/**`, `plugins/**` → `apps/web`                                                 |
| `only-web-imports-the-framework`  | everything except `apps/web` → `@tanstack/react-start`, `vite`                           |

`only-aws-package-imports-aws-sdk` already covers `apps/` (its `from` is `pathNot: '^packages/aws/'`),
so `apps/web` → `@aws-sdk/*` is **already** an error. Confirmed by reading the rule, and it will be
re-verified by planting a violation.

## 15. New ESLint rules

A `tooling/eslint-config/web.js` preset:

- `no-restricted-properties` re-bans `process.env` outside `src/server/composition/**`. The existing
  `app` preset lifts the ban for composition roots; a web app has many files that are not one.
- `no-restricted-imports` bans `@cloudpilot/plugin-*` and `@cloudpilot/aws` outside the composition
  root — the same boundary as §14, caught in the editor rather than at `pnpm boundaries`.
- `no-restricted-syntax` bans `dangerouslySetInnerHTML`, as in the `ui` preset.
- `react-hooks` recommended.

---

## 16. ADRs

**ADR-1 — The BFF is a composition root, not an application layer.**
No use case, no business rule, no cost arithmetic in `apps/web`. Accepted cost: some plumbing looks
like it "could" hold a small calculation. That is precisely the pressure the rule resists — every
architecture that grew a second application layer did so one small calculation at a time.

**ADR-2 — TanStack Start, not Next.js.**
The brief's framework boundary names "React, TanStack Start, Vite". The original M0 brief said
Next.js. Taking the newer instruction. It is also the better fit: see ADR-3. **This is the one
choice I would like confirmed explicitly**, because it is expensive to reverse later and cheap now.

**ADR-3 — No React Server Components.**
RSC would require `'use client'` directives inside `packages/ui`, which are Next.js-flavoured
build-tool pragmas. The design system would stop being plain React and start being coupled to one
framework — directly contradicting the framework-agnosticism proven in M7. SSR plus hydration
gives the same "no client fetching" property with one mental model and no directives.

**ADR-4 — Slot resolution lives in `packages/transport`, not `apps/web`.**
It is generic, it drives the dispatcher, and putting it in the BFF would make the BFF an
application layer (ADR-1). It also means a future GraphQL or mobile BFF gets it free.

**ADR-5 — The operation cache is keyed by tenant, not principal.**
Correct while output depends on the tenant and not the asker. Recorded so that the day an operation
becomes principal-dependent, this is a decision to revisit rather than a silent leak.

**ADR-6 — Plugins deliver projections; the platform never learns the domain.**
The alternative — the BFF importing FinOps projections — would be one import today and a switch
statement over plugin names within two capabilities.

---

## 17. Risks and trade-offs

| Risk                                                | Severity | Mitigation                                                                                            |
| --------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------- |
| G2 widens a published operation DTO                 | Medium   | Additive only; CLI and MCP outputs gain fields and lose none. Existing tests pin the old fields       |
| Framework choice contradicts the M0 brief           | Medium   | ADR-2; **explicit confirmation requested before Phase 1**                                             |
| SSR makes one slow operation a slow page            | Medium   | Dedup (5→3), the 900s cache, and a per-widget deadline so one timeout degrades one tile               |
| Recharts bundle size                                | Low      | Lazily imported by the chart component only                                                           |
| A hydration mismatch on a themed page               | Low      | Theme is server-resolved and applied via `data-theme`; nothing reads the OS preference (proven in M7) |
| `InMemoryCache` is per-instance                     | Low      | Acceptable for M8; a shared adapter is a binding change, and the key format already anticipates it    |
| Session signing needs a real secret in production   | Medium   | Resolved through `SecretsPort`; startup fails if absent outside development                           |
| Scope creep into Chat, or into new FinOps behaviour | Medium   | Explicitly out. The acceptance criteria include "no new business functionality"                       |

---

## 18. Implementation phases

Each phase ends green on `pnpm check`, with new boundary rules verified by planting violations.

| Phase | Deliverable                                                                                                                                                          | Proves                                                                                    |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **0** | Platform gaps: `AuthenticationPort` + `LocalDevAuthentication`; `TenantContext` + `TenantResolverPort`; `tenant` on dispatch/context; `RenderedWidget.correlationId` | The seams exist before anything depends on them                                           |
| **1** | `WidgetProjection` + registry in kernel; FinOps DTO widened (G2); FinOps projections registered                                                                      | Five widgets can be built from real operation output, with no plugin edge to the platform |
| **2** | `SlotResolver` in `packages/transport`: resolve → plan → dedup → dispatch → project → isolate errors                                                                 | The whole slice, headless and unit-tested, before a browser exists                        |
| **3** | `apps/web` skeleton: composition root, observability, session, `/dashboard` SSR, error boundaries                                                                    | Browser → BFF → plugin end to end on sample data                                          |
| **4** | Catch-all `api/$.ts`; caching; settings and reports pages; CSP and security headers                                                                                  | The HTTP adapter and the cost control                                                     |
| **5** | Security tests, E2E, one full-page visual baseline, `docs/architecture/web.md` marked Approved                                                                       | The acceptance criteria are executable                                                    |

**Local development target** — `pnpm dev:web` runs the dashboard with **no AWS credentials, no
network, no Bedrock and no auth vendor**: sample cost gateway, scripted LLM, in-memory cache,
`LocalDevAuthentication`, single-tenant resolver. The same posture that already makes
`pnpm report:weekly` work offline.

---

## Acceptance criteria trace

| #   | Criterion                             | Where it is satisfied               |
| --- | ------------------------------------- | ----------------------------------- |
| 1   | Browser never accesses AWS            | §11.1, §14                          |
| 2   | Browser never receives credentials    | §11.2, §13 security test 4          |
| 3   | Browser never receives permissions    | §7, G4, §13 security test 3         |
| 4   | Browser never authorizes              | §7, `packages/ui` purity suite      |
| 5   | `apps/web` has no business logic      | ADR-1, §1, §14                      |
| 6   | Existing `OperationDefinition` reused | §4 step 6, §9                       |
| 7   | Existing transport guarantees reused  | §4 step 6 — one pipeline, unchanged |
| 8   | Plugins stay framework-agnostic       | existing `no-plugin-to-framework`   |
| 9   | `packages/ui` stays presentation-only | ADR-3, existing purity suite        |
| 10  | Widget authorization is server-side   | §7                                  |
| 11  | Tenant boundary exists                | §6, G5                              |
| 12  | Authentication is provider-agnostic   | §5, G1                              |
| 13  | Errors isolated per widget            | §8                                  |
| 14  | Correlation ids survive the request   | §4 step 1, G4                       |
| 15  | Local development works without AWS   | §18                                 |
| 16  | Rules enforced mechanically           | §14, §15                            |
| 17  | No new business functionality         | G2 is exposure, not behaviour       |
| 18  | Chat deferred                         | Out of scope; not in the tree       |
