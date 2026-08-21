/**
 * Architectural boundary enforcement.
 *
 * Every rule here encodes a decision from docs/architecture/. A violation fails
 * the build rather than producing a warning, because an architecture that is
 * documented but not enforced decays within a few sprints.
 *
 * Rules referencing packages that do not exist yet (kernel, transport, plugins)
 * are intentional: they must be in place *before* the code they constrain, or
 * the first violation lands before the guard does.
 *
 * @type {import('dependency-cruiser').IConfiguration}
 */
module.exports = {
  forbidden: [
    // ── Tier: plugins ───────────────────────────────────────────────────────
    {
      name: 'no-plugin-to-plugin',
      comment:
        'THE CENTRAL INVARIANT. Business capabilities must never couple at compile time. ' +
        'Communicate through domain events with consumer-declared schemas instead ' +
        '(docs/architecture/plugins.md §3).',
      severity: 'error',
      from: { path: '^plugins/([^/]+)/' },
      to: {
        path: '^plugins/([^/]+)/',
        pathNot: ['^plugins/$1/'],
      },
    },
    {
      name: 'no-platform-to-plugin',
      comment:
        'The platform must never know a capability exists. Only composition roots (apps/*) ' +
        'may load plugins, and they do so through the manifest.',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^plugins/' },
    },
    {
      name: 'no-plugin-to-aws',
      comment:
        'Plugins reach AWS only through MCP or an injected, plugin-declared port ' +
        '(docs/architecture/plugins.md §9).',
      severity: 'error',
      from: { path: '^plugins/' },
      // packages/cloud is deliberately NOT listed: a plugin may depend on the
      // provider-neutral contract, which is what lets the same plugin run
      // against AWS, Azure or GCP. Only the vendor adapter is forbidden.
      to: { path: '^packages/(aws|azure|gcp)/' },
    },
    {
      name: 'no-plugin-to-mcp-server',
      comment:
        'Plugins are MCP clients, never MCP servers. The server process is the sole holder ' +
        'of AWS credentials.',
      severity: 'error',
      from: { path: '^plugins/' },
      to: { path: '^packages/mcp/src/server/' },
    },
    {
      name: 'no-plugin-to-transport-or-ui',
      comment:
        'Plugins declare a TransportExposure; they never bind it, and never import the ' +
        'design system (docs/architecture/transports.md).',
      severity: 'error',
      from: { path: '^plugins/' },
      to: { path: '^packages/(transport|ui)/' },
    },
    {
      name: 'no-plugin-to-framework',
      comment:
        'Plugins are framework- and transport-free so the same code can be exposed over ' +
        'REST, MCP, CLI and GraphQL.',
      severity: 'error',
      from: { path: '^plugins/' },
      // No `dependencyTypes` filter: an uninstalled package resolves to type
      // `unknown`, which would silently exempt it. Matching the specifier
      // itself catches the violation whether or not the package is present.
      to: {
        path: '^(react|react-dom|next|express|fastify|koa|graphql|@modelcontextprotocol)(/|$)',
      },
    },

    // ── Tier: platform ──────────────────────────────────────────────────────
    {
      name: 'only-aws-package-imports-aws-sdk',
      comment:
        'packages/aws is the single anti-corruption layer. An SDK major bump must not ripple ' +
        'outward (docs/architecture/README.md D1).',
      severity: 'error',
      from: { pathNot: '^packages/aws/' },
      // Deliberately no `dependencyTypes` filter — see no-plugin-to-framework.
      to: { path: '^(@aws-sdk/|aws-sdk$)' },
    },
    {
      name: 'only-mcp-package-imports-mcp-sdk',
      comment:
        'packages/mcp is the single MCP anti-corruption layer. The spec is versioned and its ' +
        'SDK types churn between releases; a caller pattern-matching on them would inherit that ' +
        'churn, and an SDK upgrade would become a breaking change for every consumer.',
      severity: 'error',
      from: { pathNot: '^packages/mcp/' },
      to: { path: '^@modelcontextprotocol/' },
    },
    {
      name: 'transport-stays-framework-free',
      comment:
        'packages/transport binds Operations to protocols without adopting a web framework. Its ' +
        'HTTP surface is a plain request/response shape so apps/web, a Lambda entry point or a ' +
        'Fastify host each adapt to it in a few lines, rather than this package being rewritten ' +
        'per host (docs/architecture/transports.md).',
      severity: 'error',
      from: { path: '^packages/transport/' },
      to: { path: '^(react|react-dom|next|express|fastify|koa)(/|$)' },
    },
    {
      name: 'cloud-contracts-stay-vendor-free',
      comment:
        'packages/cloud holds provider-neutral contracts only. If it ever imports a provider ' +
        'adapter or an SDK, a second provider could no longer implement it cleanly — which is ' +
        'the entire reason the package exists.',
      severity: 'error',
      from: { path: '^packages/cloud/' },
      to: { path: '^(packages/(aws|azure|gcp|mcp|transport|agent|ui)/|@aws-sdk/|aws-sdk$)' },
    },
    {
      name: 'only-config-package-reads-env',
      comment:
        'packages/config is the single sanctioned reader of process.env, and apps are the only ' +
        'other tier permitted to touch it — a composition root is where environment legitimately ' +
        'enters a process. Configuration read deep in a call stack makes a dependency invisible ' +
        'and a test non-hermetic.',
      severity: 'error',
      from: { path: '^(packages|plugins)/', pathNot: '^packages/config/' },
      to: { path: '^(dotenv|dotenv-expand)($|/)' },
    },
    {
      name: 'config-stays-sdk-free',
      comment:
        'packages/config resolves secrets through the kernel SecretsPort, so the store behind them ' +
        'is a binding decision. Importing a cloud SDK here would tie configuration to one provider.',
      severity: 'error',
      from: { path: '^packages/config/' },
      to: {
        path:
          '^(packages/(aws|azure|gcp|mcp|transport|agent|ui)/' +
          '|@cloudpilot/(aws|azure|gcp|mcp|transport|agent|ui)($|/)' +
          '|@aws-sdk/|@modelcontextprotocol/)',
      },
    },
    {
      name: 'logging-uses-otel-api-not-sdk',
      comment:
        'packages/logging depends on @opentelemetry/api only. The API no-ops until a provider is ' +
        'registered, which lets the runtime decide how traces are exported — ADOT under AgentCore, ' +
        'a collector elsewhere, nothing in a test. Bundling an SDK would make that choice for ' +
        'every host and pull an exporter into every process.',
      severity: 'error',
      from: { path: '^packages/logging/' },
      to: { path: '^@opentelemetry/(sdk-|exporter-|auto-instrumentations)' },
    },
    {
      name: 'web-routes-never-import-plugins',
      comment:
        'Only the composition root may bind a plugin. A route or component that imports one has ' +
        'business logic in it, and apps/web is a composition root and transport adapter — not a ' +
        'second application layer (docs/architecture/web.md ADR-1).',
      severity: 'error',
      from: { path: '^apps/web/src/', pathNot: '^apps/web/src/server/composition/' },
      to: { path: '^(plugins/|@cloudpilot/plugin-)' },
    },
    {
      name: 'web-never-reaches-a-cloud-directly',
      comment:
        'The web application invokes operations. A cloud adapter outside the composition root ' +
        'would mean the BFF talking to AWS, and a credential one import away from a component.',
      severity: 'error',
      from: { path: '^apps/web/src/', pathNot: '^apps/web/src/server/composition/' },
      to: { path: '^(packages/aws/|@cloudpilot/aws($|/))' },
    },
    {
      name: 'web-never-imports-mcp-internals',
      comment:
        'MCP is an agent transport, not a web concern. The browser must never be able to reach ' +
        'it, and the BFF has no reason to.',
      severity: 'error',
      from: { path: '^apps/web/' },
      to: { path: '^(@modelcontextprotocol/|packages/mcp/src/server|@cloudpilot/mcp/server)' },
    },
    {
      name: 'web-client-never-imports-server',
      comment:
        'Routes and components render. Importing src/server/ would pull the composition root — ' +
        'and the plugin, adapters and secrets it binds — into the client graph. Server code is ' +
        'reached through a loader or a server function, never by a module import.',
      severity: 'error',
      from: { path: '^apps/web/src/(routes|components)/' },
      // Static imports only. A `createServerFn` handler reaches server code
      // through `await import(...)`, and that dynamic edge is the sanctioned
      // seam: TanStack Start extracts the handler into a server bundle, so the
      // module never enters the client graph. Forbidding it too would ban the
      // one pattern that keeps the composition root off the browser's side of
      // the wire. The static form has no such protection and stays an error.
      to: { path: '^apps/web/src/server/', dependencyTypesNot: ['dynamic-import'] },
    },
    {
      name: 'nothing-imports-the-web-app',
      comment:
        'apps/web is a leaf. A package or plugin importing it would invert the dependency ' +
        'direction and drag a web framework into a Lambda.',
      severity: 'error',
      from: { path: '^(packages/|plugins/)' },
      to: { path: '^(apps/web/|@cloudpilot/web($|/))' },
    },
    {
      name: 'only-the-web-app-knows-the-framework',
      comment:
        'TanStack Start, the router and Vite are confined to apps/web. A package that imported ' +
        'one could no longer be exposed over MCP or a CLI, which is the property every plugin ' +
        'and every platform package depends on.',
      severity: 'error',
      from: { path: '^(packages/|plugins/|apps/(cli|mcp-server)/)', pathNot: '^packages/ui/' },
      to: { path: '^(@tanstack/react-start|@tanstack/react-router|vite($|/))' },
    },
    {
      name: 'ui-imports-no-plugin',
      comment:
        'packages/ui renders WidgetDescriptor and nothing else. A design system that imported a ' +
        "plugin would acquire that capability's vocabulary, and adding an agent would then mean " +
        'editing the design system — the exact coupling the widget contract exists to prevent.',
      severity: 'error',
      from: { path: '^packages/ui/' },
      to: { path: '^(plugins/|@cloudpilot/plugin-)' },
    },
    {
      name: 'ui-stays-a-pure-renderer',
      comment:
        'packages/ui may depend on @cloudpilot/types alone. Every other platform package carries ' +
        'runtime — a kernel registry, a transport client, an SDK — and importing one would put a ' +
        'decision (authorization, configuration, I/O) inside the browser, which must only render ' +
        'what the server already resolved.',
      severity: 'error',
      from: { path: '^packages/ui/' },
      to: {
        path:
          '^(packages/(kernel|shared|aws|cloud|mcp|transport|agent|config|logging)/' +
          '|@cloudpilot/(kernel|shared|aws|cloud|mcp|transport|agent|config|logging)($|/))',
      },
    },
    {
      name: 'ui-holds-no-server-runtime',
      comment:
        'packages/ui ships to a browser. A Node built-in or a cloud SDK here is either dead weight ' +
        'in the bundle or, worse, a component reading a file or a credential.',
      severity: 'error',
      from: { path: '^packages/ui/src/' },
      // Matched by specifier, with no `dependencyTypes` filter: a package that is
      // not installed resolves to nothing, and a type filter would make the rule
      // silently dead for exactly the import it is meant to catch.
      to: {
        path:
          '^(@aws-sdk/|aws-sdk$|zod$|pino$|@opentelemetry/' +
          '|node:|fs$|path$|os$|crypto$|child_process$|http$|https$)',
      },
    },
    {
      name: 'nothing-server-side-imports-ui',
      comment:
        'The kernel, plugins and transports must never import the design system. Rendering is a ' +
        'delivery concern; a plugin that imported a component could not be exposed over MCP or a ' +
        'CLI, and would drag React into a Lambda.',
      severity: 'error',
      from: {
        path: '^(packages/(kernel|shared|aws|cloud|mcp|transport|agent|config|logging)/|plugins/)',
      },
      to: { path: '^(packages/ui/|@cloudpilot/ui($|/))' },
    },
    {
      name: 'kernel-stays-neutral',
      comment:
        'packages/kernel holds interfaces and in-memory adapters only. It must import no SDK, ' +
        'no cloud provider and no framework, so the whole plugin layer stays unit-testable ' +
        'with zero credentials (docs/architecture/README.md D12).',
      severity: 'error',
      from: { path: '^packages/kernel/' },
      to: {
        path: '^packages/(aws|mcp|transport|agent|ui|logging|config)/',
      },
    },
    {
      name: 'agent-never-imports-aws',
      comment:
        'The agent kernel consumes LLMPort. Introducing LLMPort removed the last Bedrock edge ' +
        '(docs/architecture/README.md D1).',
      severity: 'error',
      from: { path: '^packages/agent/' },
      to: { path: '^packages/aws/' },
    },
    {
      name: 'agent-stays-runtime-agnostic',
      comment:
        'The agent layer must not depend on any runtime, transport or protocol. AgentCore is one ' +
        'adapter at the outermost edge; an agent runs identically under the local runner, CLI, ' +
        'REST, MCP and AgentCore because all five call AgentRunnerPort. Importing a transport or ' +
        'protocol package here would collapse that.',
      severity: 'error',
      from: { path: '^packages/agent/' },
      to: {
        // Matches BOTH the resolved workspace path and the bare package
        // specifier. A package that is not a declared dependency resolves to
        // nothing, so a path-only pattern would let exactly the import this
        // rule forbids slip through as merely "unresolvable".
        path:
          '^(packages/(transport|mcp|aws|cloud|ui)/' +
          '|@cloudpilot/(transport|mcp|aws|cloud|ui)($|/)' +
          '|@aws-sdk/|@modelcontextprotocol/' +
          '|(express|fastify|koa|next|react|react-dom)($|/))',
      },
    },
    {
      name: 'transport-never-special-cases-a-plugin',
      comment: 'Transport adapters are generic; they bind Operations without knowing the source.',
      severity: 'error',
      from: { path: '^packages/transport/' },
      to: { path: '^plugins/' },
    },
    {
      name: 'ui-depends-only-on-types',
      comment:
        'The design system stays pure and Storybook-able: no data fetching, no business logic.',
      severity: 'error',
      from: { path: '^packages/ui/' },
      to: {
        path: '^packages/',
        pathNot: '^packages/(ui|types)/',
      },
    },
    {
      name: 'types-has-no-workspace-dependencies',
      comment: 'packages/types is the root of the graph and must stay dependency-free.',
      severity: 'error',
      from: { path: '^packages/types/' },
      to: { path: '^(packages|plugins|apps)/', pathNot: '^packages/types/' },
    },
    {
      name: 'shared-depends-only-on-types',
      comment:
        'The Shared Kernel must be importable from any layer without dragging in infrastructure.',
      severity: 'error',
      from: { path: '^packages/shared/' },
      to: { path: '^packages/', pathNot: '^packages/(shared|types)/' },
    },

    // ── Layering within a plugin ────────────────────────────────────────────
    {
      name: 'domain-never-imports-outward',
      comment:
        'The Dependency Rule. A plugin domain layer is pure and has zero I/O, which is what ' +
        'makes it testable without a single mock.',
      severity: 'error',
      from: { path: '^plugins/[^/]+/src/domain/' },
      to: { path: '^plugins/[^/]+/src/(infrastructure|agent|operations|ui)/' },
    },
    {
      name: 'application-never-imports-infrastructure',
      comment:
        'Use cases own their ports; adapters conform to them. Dependency Inversion done properly.',
      severity: 'error',
      from: { path: '^plugins/[^/]+/src/application/' },
      to: { path: '^plugins/[^/]+/src/(infrastructure|agent)/' },
    },

    // ── Hygiene ─────────────────────────────────────────────────────────────
    {
      name: 'no-circular',
      comment:
        'Cycles defeat incremental builds and make reasoning about initialization order impossible.',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'no-orphans',
      comment: 'Unreachable modules are dead code; delete them rather than letting them rot.',
      severity: 'warn',
      from: {
        orphan: true,
        pathNot: [
          '(^|/)\\.[^/]+\\.(js|cjs|mjs|ts|json)$',
          '\\.d\\.ts$',
          '(^|/)tsconfig\\.json$',
          '(^|/)(eslint|vitest|prettier|turbo|vite|playwright)\\.config\\.(js|cjs|mjs|ts)$',
          // Framework entry points. File-based routing discovers these by
          // convention through a generated route tree that is itself excluded
          // from the cruise, so nothing here appears to import them.
          '^apps/web/src/router\\.tsx$',
          '^apps/web/src/routes/',
          // Storybook's config is loaded by Storybook, not imported by source.
          '(^|/)\\.storybook/',
        ],
      },
      to: {},
    },
    {
      name: 'no-unresolvable',
      comment:
        'An import that cannot be resolved is either a typo or a phantom dependency that ' +
        'works locally and fails in a clean install. It also prevents the boundary rules ' +
        'above from classifying the module correctly.',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true },
    },
    {
      name: 'no-deprecated-core',
      comment: 'Deprecated Node core modules are removed in later majors.',
      severity: 'error',
      from: {},
      to: { dependencyTypes: ['core'], path: '^(punycode|domain|sys|constants)$' },
    },
    {
      name: 'not-to-dev-dep-in-src',
      comment:
        'A devDependency imported from src/ works locally and fails in production. A *peer* ' +
        'dependency is exempt: react in packages/ui is declared dev (so the package builds and ' +
        'tests on its own) and peer (so the consumer supplies the single copy), which is the ' +
        'correct arrangement for a component library rather than a mistake.',
      severity: 'error',
      from: {
        path: '^(packages|plugins|apps)/[^/]+/src/',
        pathNot: '\\.(test|spec|stories)\\.tsx?$',
      },
      to: { dependencyTypes: ['npm-dev'], dependencyTypesNot: ['npm-peer'], pathNot: '^@types/' },
    },
  ],

  options: {
    // `doNotFollow`, not `exclude`. Built output must still be *recorded* as a
    // dependency — a workspace import resolves to `<package>/dist/index.js`, and
    // excluding that path made every workspace-to-workspace rule pass vacuously
    // the moment the target package had been built. Which, since `typecheck`
    // depends on `^build`, was always. Traversing into the emitted JavaScript is
    // still pointless, so it is not followed.
    doNotFollow: { path: '(node_modules|/dist/)' },
    exclude: {
      path: [
        '\\.test\\.tsx?$',
        '\\.spec\\.tsx?$',
        '/\\.next/',
        '/coverage/',
        '/src/generated/',
        // Generated by the TanStack Router plugin and regenerated on every
        // build. It carries a type-only import back to `router.tsx`, which is a
        // cycle on paper and nothing at runtime — and it is not ours to fix.
        '/routeTree\\.gen\\.ts$',
      ],
    },
    tsPreCompilationDeps: true,
    combinedDependencies: true,
    tsConfig: { fileName: 'tsconfig.base.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      extensions: ['.js', '.ts', '.d.ts', '.tsx', '.json'],
      mainFields: ['module', 'main', 'types'],
    },
    reporterOptions: {
      dot: { collapsePattern: 'node_modules/(@[^/]+/[^/]+|[^/]+)' },
      text: { highlightFocused: true },
    },
  },
};
