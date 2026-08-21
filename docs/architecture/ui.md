# The Design System

> **Status:** Approved (Milestone 7 complete)
> **Package:** `packages/ui`

## 1. One rule

**The browser renders. It does not decide.**

`packages/ui` never decides authorization, visibility, capability, configuration or feature
availability. It receives a `RenderedWidget` that the server has already resolved — filtered by
permission, sized, themed and formatted — and turns it into a React tree.

Everything in this document follows from that sentence.

## 2. What crosses the boundary

```
plugin                    kernel                     BFF                  browser
──────                    ──────                     ───                  ───────
WidgetDescriptor  ──▶  WidgetRegistry.resolve()  ──▶  RenderedWidget  ──▶  WidgetRenderer
(what exists)          (who may see it)               (what to paint)      (paint it)

CostReport        ──▶  toMetricView(), …         ──▶  WidgetContent
(domain values)        (plugin projection)            (display-ready)
```

Two contracts, both in `@cloudpilot/types`:

| Type               | Answers                                    | Decided by                      |
| ------------------ | ------------------------------------------ | ------------------------------- |
| `WidgetDescriptor` | What exists, for whom, where, at what size | plugin declares, kernel filters |
| `WidgetContent`    | What it says                               | plugin projects                 |

### `RenderedWidget` has no `permissions` field

Deliberately. A client that received one could be tempted to enforce it, and a client-side
permission check is a suggestion rather than a control. By the time a descriptor is serialised,
`WidgetRegistry.resolve()` has already dropped every widget the viewer may not see — **omitted
entirely, never rendered as an errored tile**, because a visibly failing tile discloses that the
capability exists.

### Display-ready means display-ready

Every string in a view model is exactly the string that will be painted:

- Money arrives as `"$412.60"`, not a scaled `bigint` and a currency code.
- Timestamps arrive as `"2 Aug, 14:03"`, not an epoch.
- Chart axis ticks arrive as `{ value: 400, label: "$400" }` — the position **and** the text.
- Percentages arrive as `"+26.4%"`, sign included.

The single exception is `ChartPoint.y`. A chart's shape _is_ the numbers, so one raw coordinate
per point is unavoidable; everything a viewer reads as text is supplied alongside it, already
formatted.

### Sentiment is domain knowledge

`MetricDelta` carries `direction` and `sentiment` separately. The arrow points up for both a cost
rise and a savings rise; only the plugin knows which is bad news. A design system that inferred
colour from direction would be wrong for half of the platform's future capabilities.

### Narrative is structured, never markup

Narrative content is largely model-generated. Handing the browser a string to interpret as
Markdown or HTML would make an LLM's output an injection path into the DOM — with the twist that
the attacker's input reaches the _model_, not the browser.

`NarrativeBlock` is a discriminated union of heading, paragraph, list, callout and table. There is
no syntax to escape because there is no parser. Markdown from the model is converted to blocks
**on the server**, by `plugins/finops/src/ui/projection.ts`, using a reader that understands only
what the prompt is instructed to emit. `<script>alert(1)</script>` survives as the literal
characters a reader should see — and there is a screenshot baseline proving it.

## 3. Why `WidgetRegistry` is in the kernel and not here

Resolution — _which widgets, for whom, at what size and theme_ — must run server-side, in the BFF,
before any descriptor reaches the browser. A registry living in the design system could only
filter what had already been shipped.

`packages/ui` keeps the genuinely presentational half: one component per category, the layout
grid, and the loading, empty and error surfaces.

## 4. Categories, not components

A descriptor names a **category**; `packages/ui` binds a component to it.

| Category    | Component         | Shape                                  |
| ----------- | ----------------- | -------------------------------------- |
| `metric`    | `MetricWidget`    | headline figure with an optional delta |
| `table`     | `TableWidget`     | ordered rows of display-ready strings  |
| `chart`     | `ChartWidget`     | line / bar / area over Recharts        |
| `narrative` | `NarrativeWidget` | structured blocks with attribution     |
| `document`  | `DocumentWidget`  | long-form report with downloads        |
| `timeline`  | `TimelineWidget`  | events by tone                         |

`WidgetRenderer` switches on `content.category`, not `descriptor.category`, so the data chooses its
own renderer and a mismatch is impossible at the call site. Agreement between the two is enforced
once, server-side, by `renderedWidgetSchema`.

Adding a capability adds **widgets, not components**. An Incident Agent contributing a timeline of
alerts touches no file in `packages/ui` or `apps/web`.

## 5. How the rule is enforced

Three independent mechanisms, because one config accidentally disabled should not silently retire
the guarantee.

**dependency-cruiser** — the package graph:

| Rule                             | Forbids                                                                       |
| -------------------------------- | ----------------------------------------------------------------------------- |
| `ui-imports-no-plugin`           | any `plugins/*` or `@cloudpilot/plugin-*` import                              |
| `ui-stays-a-pure-renderer`       | kernel, shared, aws, cloud, mcp, transport, agent, config, logging            |
| `ui-holds-no-server-runtime`     | AWS SDK, zod, pino, OpenTelemetry, Node built-ins                             |
| `nothing-server-side-imports-ui` | the reverse edge — no plugin or platform package may import the design system |

`packages/ui` depends on exactly one CloudPilot package: `@cloudpilot/types`, which compiles to an
empty ES module and so costs a browser bundle nothing.

**ESLint** (`tooling/eslint-config/ui.js`) — the identifiers a package graph cannot see:
`fetch`, `XMLHttpRequest`, `localStorage`, `sessionStorage`, `process`, `document.cookie`,
`dangerouslySetInnerHTML`, and any member access named `permissions`, `hasPermission`,
`isAuthorized` or `canAccess`.

**`purity.test.ts`** — reads what is actually on disk and asserts the package contains no fetch, no
configuration read, no storage access, no authorization check, no clock read, no raw HTML, no
`toFixed`/`toLocaleString`, and no `.sort()`. The suite also asserts it found the files, so a glob
that matched nothing cannot make every check pass vacuously.

## 6. The quality chain

```
widget  →  story  →  DOM test  →  screenshot test
```

`src/stories/catalogue.ts` is the single source of truth. A story is **pure data**: a
`RenderedWidget` exactly as a server would send it, plus the theme and the width to render it at.

Three consumers enumerate that one array:

| Consumer                     | Runs in   | Answers                      | Gate               |
| ---------------------------- | --------- | ---------------------------- | ------------------ |
| `widget-renderer.test.tsx`   | jsdom     | is the right thing on screen | `pnpm check`       |
| `visual/screenshots.spec.ts` | Chrome    | does it _look_ right         | `pnpm test:visual` |
| `widgets.stories.tsx`        | Storybook | can a designer review it     | `pnpm storybook`   |

Adding a widget state adds a story, and the story is immediately covered by a structural test and
a pixel baseline. There is no second list to forget to update — which is what makes "every widget
has a story" true rather than aspirational.

### Determinism

A screenshot suite that flakes gets disabled within a month, so every source of variance is closed
deliberately rather than tolerated.

**In the page:**

- **One story per page**, at a declared width — neighbours cannot shift a card, and a failing diff
  points at exactly one story.
- **`data-motion="off"`** on the host, which `styles.css` turns into zero-duration animations. A
  skeleton captured mid-pulse is a different image every run.
- **`isAnimationActive={false}`** on every Recharts series.
- **`data-ready`**, set after two animation frames, so Playwright never captures a chart that has
  not finished laying out its axes.
- **No clock anywhere in the package** — a relative timestamp would change the image every run.

**In the harness:**

- **A built bundle, served statically.** Not the dev server: Vite transforms modules on first
  request and injects an HMR client, so the first page load of a run does more work than the rest.
  On a slow or emulated CPU that is the difference between a story being ready in 200ms and
  exceeding the test timeout.
- **Bounded workers (4), not one per core.** A suite whose result depends on how busy the machine
  is is not deterministic.
- **Fixed locale, timezone and colour scheme**, because font fallback and form-control rendering
  follow them.
- **Rendering flags** — `--disable-lcd-text`, `--font-render-hinting=none`,
  `--force-color-profile=srgb`, `--hide-scrollbars` — disabling the three things that make an
  otherwise identical page render differently on two machines.

**In the toolchain:**

- **`@playwright/test` is pinned to an exact version**, not a range. The browser build ships with
  the package, so a caret would let a routine `pnpm update` silently invalidate every baseline. The
  earlier configuration used `channel: 'chrome'` — the machine's Google Chrome, which auto-updates
  — and that is not a baseline, it is a moving target.
- **CI runs inside `mcr.microsoft.com/playwright:v1.62.1-noble`**, pinned to that same version.
  `ubuntu-latest` alone is not enough: GitHub refreshes the image monthly, and a font package bump
  would rebase every baseline overnight and present it as a design regression.

## 7. Baselines

Baselines are stored per platform (`{platform}` in `snapshotPathTemplate`) because font
rasterisation differs between macOS and Linux on nearly every glyph. Both sets are committed:

| Set       | Produced by                       | Role                                  |
| --------- | --------------------------------- | ------------------------------------- |
| `-linux`  | the pinned container, on any host | **the authority** — CI compares these |
| `-darwin` | a developer's machine             | fast local feedback while designing   |

### The exact commands

```bash
# Verify against the committed baselines for THIS host (fast, local).
pnpm test:visual

# Verify against the Linux baselines, in the identical image CI uses.
# This is what CI runs; it is reproducible on any host with Docker.
pnpm test:visual:linux

# Regenerate. Read the diff first — a baseline update is the answer
# "yes, that change was intended", not a way to make a red build green.
pnpm test:visual:update          # this host's set
pnpm test:visual:linux:update    # the Linux set that gates merges
```

`packages/ui/scripts/linux-visual.sh` streams the working tree into the container as a tar rather
than bind-mounting it — the host `node_modules` holds darwin/arm64 binaries, and mounting those
over a Linux container breaks esbuild, rollup and the Playwright driver. It passes
`--platform linux/amd64` explicitly, because an Apple Silicon host would otherwise build an arm64
container and produce a baseline CI would never match.

The script refuses to run if the image tag and the pinned `@playwright/test` version disagree.
**Bumping Playwright means editing three places together** — `packages/ui/package.json`, the
`IMAGE` in that script, and `container.image` in `.github/workflows/ci.yml` — and then
regenerating both baseline sets.

### The CI job has no escape hatch

It asserts the image matches the pinned version, asserts Linux baselines are present (naming the
command if they are not), and runs the suite. There is no skip, no warning path and no
`continue-on-error`: a missing or failing baseline fails the build. On failure it uploads the
Playwright HTML report and the actual/expected/diff images as an artefact.

Both baseline sets were verified byte-identical across two independent container runs before being
committed.

## 8. Theming

Theme is a **resolved preference** — stored per user, sent with the page, and used by
`WidgetRegistry.resolve()` to filter out widgets that do not support it. `ThemeProvider` applies
`data-theme` and nothing else: it does not read `prefers-color-scheme`, does not persist a choice
and offers no toggle. A component that picked its own theme could disagree with the server about
which widgets should exist.

Colour reaches a component only as a **role**: `TONE_TEXT`, `TONE_SOFT_SURFACE`, `TONE_DOT` and
`TONE_STROKE` in `theme/tokens.ts` are the only place a semantic tone becomes a visual decision.
Recharts needs a concrete colour rather than a class, so `TONE_STROKE` reads the same CSS variables
the utility classes do — one definition, two consumers, no second palette to keep in sync.

## 9. What is deliberately absent

| Absent                | Because                                                                              |
| --------------------- | ------------------------------------------------------------------------------------ |
| Data fetching         | `apps/web` owns it; a component that could load data could decide what a viewer sees |
| Sorting and filtering | the server ordered the rows; re-sorting means parsing formatted strings              |
| A Markdown renderer   | structured blocks are what make model output safe                                    |
| A permission check    | it would be a suggestion, not a control                                              |
| A theme toggle        | the theme is a resolved preference, and it gates widget resolution                   |
| `Intl` formatting     | a locale is configuration, and configuration is a server concern                     |

## 10. Files

```
packages/ui/
├── src/
│   ├── theme/            tokens (roles → classes) · ThemeProvider (applies, never chooses)
│   ├── primitives/       WidgetCard · DataTable · NarrativeBlocks · Loading/Empty/Error
│   ├── widgets/          one component per category
│   ├── stories/          catalogue.ts (pure data) · widgets.stories.tsx (CSF over it)
│   ├── widget-renderer.tsx   the one dispatch: content.category → component
│   ├── widget-grid.tsx       renders a resolved slot in the order it arrived
│   ├── purity.test.ts        asserts the rule against the source on disk
│   └── styles.css            Tailwind v4 tokens, light + dark
├── visual/
│   ├── host/             one story per page, for Playwright and for humans
│   ├── screenshots.spec.ts
│   └── __screenshots__/  committed baselines, per platform (linux = authority)
├── scripts/
│   └── linux-visual.sh   runs the suite in the pinned CI image, on any host
└── .storybook/
```
