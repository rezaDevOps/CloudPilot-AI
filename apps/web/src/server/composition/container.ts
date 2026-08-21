import { parsePrompt } from '@cloudpilot/agent';
import {
  AwsCostExplorerGateway,
  AwsRequestExecutor,
  BedrockLLMAdapter,
  CloudWatchAuditSink,
  DynamoDbCache,
  S3Storage,
  createBedrockConverse,
  createCloudWatchAuditWriter,
  createCostExplorerSend,
  createDynamoDbCacheStore,
  createS3ObjectStore,
} from '@cloudpilot/aws';
import { SampleCostGateway, type CostGatewayPort } from '@cloudpilot/cloud';
import type { PlatformConfig } from '@cloudpilot/config';
import {
  AllowAllAuthorization,
  AllowAllPolicy,
  DenyAllAuthorization,
  DenyAllPolicy,
  FakeLLM,
  InMemoryAuditSink,
  InMemoryCache,
  InMemoryStorage,
  InProcessEventBus,
  LocalDevAuthentication,
  SingleTenantResolver,
  SystemClock,
  UuidIdGenerator,
  WidgetProjectionRegistry,
  WidgetRegistry,
  createPluginContext,
  textResponse,
  type AuditPort,
  type AuthenticationPort,
  type AuthorizationPort,
  type CachePort,
  type LLMPort,
  type LoggerPort,
  type MetricsPort,
  type PolicyPort,
  type Principal,
  type StoragePort,
  type TenantResolverPort,
  type TracingPort,
} from '@cloudpilot/kernel';
import { EmfMetrics, OtelTracing, StructuredLogger } from '@cloudpilot/logging';
import {
  GatewayCostDataAdapter,
  LlmSummarizer,
  MarkdownReportRenderer,
  createFinOpsPlugin,
} from '@cloudpilot/plugin-finops';
import { ConfigurationError, SemVer, ok, type CloudPilotError } from '@cloudpilot/shared';
import {
  OperationDispatcher,
  OperationRegistry,
  SlotResolver,
  type DispatcherDependencies,
} from '@cloudpilot/transport';
import type { CloudAccountRef, ModelAlias, PluginId, Result, TenantId } from '@cloudpilot/types';

import { WEEKLY_COST_SUMMARY_V1 } from './prompts.js';

/**
 * The web application's composition root.
 *
 * **The only file in `apps/web` that knows a plugin exists**, and the only one
 * permitted to read the environment. Everything above it — routes, loaders,
 * components — sees a `Container` of ports and registries and could not name
 * FinOps if it wanted to. An ESLint rule and a dependency-cruiser rule both say
 * so, and both are verified by planting a violation.
 *
 * Built once per process and reused. Constructing it per request would rebuild
 * the plugin registry, discard the cache and re-parse the prompt on every page
 * load.
 */

const PLATFORM_VERSION = '0.1.0';

export type DataSource = 'aws' | 'sample';

export interface ContainerOptions {
  /** Validated once at startup by `@cloudpilot/config`. Never re-read below this file. */
  readonly config: PlatformConfig;
  readonly source: DataSource;
  /** Offline mode substitutes a scripted model, so a dashboard needs no credentials. */
  readonly offlineSummary: boolean;
  /**
   * Development-only overrides.
   *
   * Both exist to make a *state* reproducible rather than to change behaviour:
   * a restricted viewer and a failed widget are states the dashboard must
   * handle, and a screenshot of each is worth more than a description. They are
   * refused unless configuration already permits insecure local auth, which
   * `loadConfig` refuses in production — so neither can reach a deployment.
   */
  readonly dev?: {
    /** Roles the local principal holds. Defaults to `operator`. */
    readonly roles?: readonly string[];
    /** Makes the sample gateway fail for queries of this length, in days. */
    readonly failForDays?: number;
  };
}

export interface Container {
  readonly registry: OperationRegistry;
  /** Durable storage for generated artefacts. In-memory offline. */
  readonly storage: StoragePort;
  readonly dispatcher: OperationDispatcher;
  /**
   * The dispatcher's bindings.
   *
   * Exposed so a test can rebuild the dispatcher with one port swapped rather
   * than hand-assembling a stand-in — which would measure the stand-in.
   */
  readonly dispatcherDependencies: DispatcherDependencies;
  readonly slots: SlotResolver;
  readonly widgets: WidgetRegistry;
  readonly authentication: AuthenticationPort;
  readonly tenants: TenantResolverPort;
  readonly logger: LoggerPort;
  readonly config: PlatformConfig;
}

interface Observability {
  readonly logger: LoggerPort;
  readonly metrics: MetricsPort;
  readonly tracing: TracingPort;
}

/**
 * The identity a local development session runs as.
 *
 * Roles here are the *identity's*; the permissions a viewer holds are derived
 * from them in `permissionsFor`, so the mapping is in one place rather than
 * spread across routes.
 */
function localPrincipal(options: ContainerOptions): Principal {
  return {
    id: 'local-operator',
    type: 'user',
    roles: options.dev?.roles ?? ['operator'],
  };
}

const LOCAL_TENANT_ACCOUNT: CloudAccountRef = {
  provider: 'aws' as never,
  accountId: '000000000000',
  displayName: 'Local sample account',
  regions: ['us-east-1'],
};

export async function createContainer(
  options: ContainerOptions,
): Promise<Result<Container, CloudPilotError>> {
  const { config } = options;
  const observability = buildObservability(config);

  const prompt = parsePrompt(WEEKLY_COST_SUMMARY_V1, 'weekly-cost-summary.v1.md');
  if (!prompt.ok) return prompt;

  const ids = new UuidIdGenerator();

  const executor = new AwsRequestExecutor({
    logger: observability.logger,
    metrics: observability.metrics,
    tracing: observability.tracing,
    region: config.aws.region,
  });

  const llm = buildLlm(options, executor, prompt.value.metadata.model.alias);
  if (!llm.ok) return llm;

  const plugin = createFinOpsPlugin({
    costData: new GatewayCostDataAdapter(buildCostGateway(options, executor), ids),
    renderer: new MarkdownReportRenderer(),
    summarizer: new LlmSummarizer({ llm: llm.value, prompt: prompt.value }),
  });

  const version = SemVer.parse(PLATFORM_VERSION);
  if (!version.ok) return version;

  const context = createPluginContext({
    pluginId: 'finops' as PluginId,
    platformVersion: version.value,
    logger: observability.logger,
    metrics: observability.metrics,
    tracing: observability.tracing,
    clock: new SystemClock(),
    ids,
    events: new InProcessEventBus(observability.logger),
    llm: llm.value,
  });

  const registration = await plugin.register(context);
  if (!registration.ok) return registration;

  const registry = new OperationRegistry();
  const registered = registry.registerAll('finops' as PluginId, registration.value.operations);
  if (!registered.ok) return registered;

  const widgets = new WidgetRegistry();
  const widgetsAdded = widgets.registerAll('finops' as PluginId, registration.value.ui);
  if (!widgetsAdded.ok) return widgetsAdded;

  const projections = new WidgetProjectionRegistry();
  const projectionsAdded = projections.registerAll(
    'finops' as PluginId,
    registration.value.projections ?? [],
  );
  if (!projectionsAdded.ok) return projectionsAdded;

  const { authz, policy } = buildSecurity(config);

  const dispatcherDependencies: DispatcherDependencies = {
    registry,
    authz,
    policy,
    audit: buildAudit(config),
    logger: observability.logger,
    metrics: observability.metrics,
    tracing: observability.tracing,
    clock: new SystemClock(),
    ids,
    cache: buildCache(config),
  };

  const dispatcher = new OperationDispatcher(dispatcherDependencies);

  const authentication = buildAuthentication(config, options);
  if (!authentication.ok) return authentication;

  return ok({
    registry,
    dispatcher,
    dispatcherDependencies,
    storage: buildStorage(config),
    slots: new SlotResolver({
      widgets,
      projections,
      dispatcher,
      logger: observability.logger,
    }),
    widgets,
    authentication: authentication.value,
    tenants: new SingleTenantResolver({
      tenantId: 'local' as TenantId,
      displayName: 'Local Development',
      accounts: [LOCAL_TENANT_ACCOUNT],
      defaultAccountId: LOCAL_TENANT_ACCOUNT.accountId,
    }),
    logger: observability.logger,
    config,
  });
}

/**
 * The permissions a principal holds.
 *
 * Derived from roles in one place rather than in each route, and consumed by
 * `WidgetRegistry.resolve()` server-side. A viewer whose roles map to nothing
 * sees a dashboard with no widgets — not a dashboard of errors, and not a
 * payload naming widgets they may not have.
 */
export function permissionsFor(principal: Principal): readonly string[] {
  const granted = new Set<string>();

  for (const role of principal.roles) {
    if (role === 'operator' || role === 'admin') {
      granted.add('finops.reports.read');
      granted.add('finops.cost.read');
      // Narrative is gated separately from the figures: an organisation may be
      // willing to show spend without showing what a model says about it.
      granted.add('finops.insights.read');
    }

    // A role that sees the numbers but not the narrative. Kept deliberately, as
    // the case that proves an unauthorized widget is *absent* from the payload
    // rather than rendered as an error.
    if (role === 'cost-reader') granted.add('finops.reports.read');
  }

  return [...granted].sort();
}

/**
 * Observability for a long-running server.
 *
 * Both logs and metrics go to stderr, as in the CLI: stdout belongs to the
 * process manager here, and an EMF document interleaved with a framework's
 * startup banner is neither readable nor parseable.
 */
function buildObservability(config: PlatformConfig): Observability {
  return {
    logger: new StructuredLogger({
      level: config.observability.logLevel,
      serviceName: config.observability.serviceName,
      pretty: config.observability.prettyLogs,
    }),
    metrics: new EmfMetrics({
      defaultDimensions: { service: config.observability.serviceName },
      enabled: config.observability.metricsEnabled,
      write: (line) => {
        process.stderr.write(`${line}\n`);
      },
    }),
    tracing: new OtelTracing({
      serviceName: config.observability.serviceName,
      enabled: config.observability.tracingEnabled,
    }),
  };
}

/**
 * The result cache.
 *
 * DynamoDB when a deployment names a table, in-memory otherwise. On Lambda each
 * execution environment has its own memory, so an in-process cache multiplies
 * Cost Explorer requests by the number of warm environments — at $0.01 each
 * that is a billing consequence, which is why the shared binding exists.
 */
function buildCache(config: PlatformConfig): CachePort {
  const table = config.resources.cacheTable;
  if (table === undefined) return new InMemoryCache();

  return new DynamoDbCache({
    store: createDynamoDbCacheStore({
      region: config.aws.region,
      tableName: table,
      requestTimeoutMs: config.aws.requestTimeoutMs,
    }),
  });
}

/**
 * The audit sink.
 *
 * CloudWatch Logs when a deployment names a log group. The in-memory sink loses
 * the trail when the process ends — every few minutes on Lambda — and an audit
 * trail that evaporates is not one.
 */
function buildAudit(config: PlatformConfig): AuditPort {
  const logGroup = config.resources.auditLogGroup;
  if (logGroup === undefined) return new InMemoryAuditSink();

  return new CloudWatchAuditSink({
    writer: createCloudWatchAuditWriter({
      region: config.aws.region,
      logGroupName: logGroup,
      // One stream per execution environment: separate streams sidestep the
      // contention a shared one creates, and make a single instance's activity
      // readable on its own.
      logStreamName: `${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}`,
    }),
  });
}

/**
 * Durable storage for the one artefact the product persists.
 *
 * Absent outside a deployment, which is why the offline path needs no bucket.
 */
function buildStorage(config: PlatformConfig): StoragePort {
  const bucket = config.resources.reportsBucket;
  if (bucket === undefined) return new InMemoryStorage();

  return new S3Storage({
    store: createS3ObjectStore({
      region: config.aws.region,
      bucket,
      requestTimeoutMs: config.aws.requestTimeoutMs,
    }),
    rootPrefix: 'reports',
  });
}

function buildCostGateway(
  options: ContainerOptions,
  executor: AwsRequestExecutor,
): CostGatewayPort {
  if (options.source === 'sample') {
    return new SampleCostGateway(undefined, options.dev?.failForDays);
  }

  return new AwsCostExplorerGateway({
    executor,
    send: createCostExplorerSend({
      region: options.config.aws.region,
      requestTimeoutMs: options.config.aws.requestTimeoutMs,
    }),
    defaultMaxRequests: options.config.aws.maxRequestsPerOperation,
  });
}

function buildLlm(
  options: ContainerOptions,
  executor: AwsRequestExecutor,
  alias: ModelAlias,
): Result<LLMPort, CloudPilotError> {
  if (options.offlineSummary) {
    // A scripted model, so the dashboard renders a complete AI Insights tile
    // with no AWS account and no network. The alternative is a product nobody
    // can look at before provisioning Bedrock access.
    return ok(new FakeLLM([textResponse(offlineNarrative())]));
  }

  if (options.config.models[alias] === undefined) {
    return {
      ok: false,
      error: new ConfigurationError('No model configured for the alias this prompt requires', {
        context: { alias, configured: Object.keys(options.config.models) },
      }),
    };
  }

  return ok(
    new BedrockLLMAdapter({
      executor,
      converse: createBedrockConverse({ region: options.config.aws.region }),
      resolveModel: (requested: ModelAlias) => options.config.models[requested],
      defaultContext: () => ({ correlationId: crypto.randomUUID() as never }),
    }),
  );
}

/**
 * Authentication bindings.
 *
 * `LocalDevAuthentication` refuses to construct unless configuration explicitly
 * permits insecure local auth, and `loadConfig` refuses that flag in production.
 * A production deployment therefore fails at startup with a configuration error
 * naming the missing adapter, rather than starting up wide open.
 */
function buildAuthentication(
  config: PlatformConfig,
  options: ContainerOptions,
): Result<AuthenticationPort, CloudPilotError> {
  if (!config.security.allowInsecureLocalAuth) {
    return {
      ok: false,
      error: new ConfigurationError(
        'No authentication provider is configured for this environment',
        {
          context: {
            hint: 'bind an OIDC AuthenticationPort adapter, or enable allowInsecureLocalAuth outside production',
          },
        },
      ),
    };
  }

  return ok(
    new LocalDevAuthentication({
      principal: localPrincipal(options),
      allowInsecureLocalAuth: true,
    }),
  );
}

/** Authorization and policy, permissive only when configuration says so. */
function buildSecurity(config: PlatformConfig): {
  authz: AuthorizationPort;
  policy: PolicyPort;
} {
  if (!config.security.allowInsecureLocalAuth) {
    return { authz: new DenyAllAuthorization(), policy: new DenyAllPolicy() };
  }

  return {
    authz: new AllowAllAuthorization('I understand this disables authorization'),
    policy: new AllowAllPolicy('I understand this disables policy enforcement'),
  };
}

/** The scripted narrative the offline model returns. */
function offlineNarrative(): string {
  return [
    '### Biggest spending',
    '',
    'Amazon EC2 dominates the period at $412.60, just over half of all spend.',
    'Amazon RDS follows at $198.30.',
    '',
    '### Largest increases',
    '',
    'Amazon EC2 rose $86.20 against the previous period, the largest single movement.',
    '',
    '### Optimisation opportunities',
    '',
    '- **Amazon EC2** — the increase is concentrated enough to be worth attributing.',
    '- **Amazon RDS** — steady spend of this size is a candidate for a savings plan.',
    '',
    '_This summary was generated in offline mode from sample data._',
  ].join('\n');
}
