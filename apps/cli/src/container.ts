import { parsePrompt, type Prompt } from '@cloudpilot/agent';
import {
  AwsCostExplorerGateway,
  AwsRequestExecutor,
  BedrockLLMAdapter,
  createBedrockConverse,
  createCostExplorerSend,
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
  InProcessEventBus,
  SystemClock,
  UuidIdGenerator,
  WidgetRegistry,
  createPluginContext,
  textResponse,
  type AuthorizationPort,
  type LLMPort,
  type LoggerPort,
  type MetricsPort,
  type PluginContext,
  type PolicyPort,
  type Principal,
  type TracingPort,
} from '@cloudpilot/kernel';
import { EmfMetrics, OtelTracing, StructuredLogger } from '@cloudpilot/logging';
import {
  GatewayCostDataAdapter,
  LlmSummarizer,
  MarkdownReportRenderer,
  createFinOpsPlugin,
} from '@cloudpilot/plugin-finops';
import { ConfigurationError, SemVer, err, ok, type CloudPilotError } from '@cloudpilot/shared';
import type { ModelAlias, PluginId, Result } from '@cloudpilot/types';
import { OperationDispatcher, OperationRegistry } from '@cloudpilot/transport';

import { WEEKLY_COST_SUMMARY_V1 } from './prompts.js';

/**
 * The CLI composition root.
 *
 * The only place in the process that knows AWS exists, which model backs the
 * `reasoning` alias, or how anything is wired. Everything below it — the
 * plugin, the use case, the domain — sees ports.
 *
 * Configuration arrives already validated by `@cloudpilot/config`; nothing
 * here reads the environment.
 */

const PLATFORM_VERSION = '0.1.0';

export type DataSource = 'aws' | 'sample';

export interface ContainerOptions {
  readonly source: DataSource;
  /** Validated once at startup. Never re-read below this file. */
  readonly config: PlatformConfig;
  /** Offline mode substitutes a scripted model so a report needs no credentials. */
  readonly offlineSummary: boolean;
  readonly verbose: boolean;
}

export interface Container {
  readonly registry: OperationRegistry;
  readonly dispatcher: OperationDispatcher;
  /** Metadata only. `packages/ui` binds a component per category. */
  readonly widgets: WidgetRegistry;
  readonly logger: LoggerPort;
  readonly principal: Principal;
}

/** The identity a CLI invocation runs as. */
const CLI_PRINCIPAL: Principal = {
  id: 'cli',
  type: 'service',
  roles: ['operator'],
};

interface Observability {
  readonly logger: LoggerPort;
  readonly metrics: MetricsPort;
  readonly tracing: TracingPort;
}

export async function createContainer(
  options: ContainerOptions,
): Promise<Result<Container, CloudPilotError>> {
  const { config } = options;
  const observability = buildObservability(config);

  const prompt = parsePrompt(WEEKLY_COST_SUMMARY_V1, 'weekly-cost-summary.v1.md');
  if (!prompt.ok) return prompt;

  const executor = new AwsRequestExecutor({
    logger: observability.logger,
    metrics: observability.metrics,
    tracing: observability.tracing,
    region: config.aws.region,
  });

  const llm = buildLlm(options, executor, prompt.value);
  if (!llm.ok) return llm;

  const ids = new UuidIdGenerator();

  const plugin = createFinOpsPlugin({
    costData: new GatewayCostDataAdapter(buildCostGateway(options, executor), ids),
    renderer: new MarkdownReportRenderer(),
    summarizer: new LlmSummarizer({ llm: llm.value, prompt: prompt.value }),
  });

  const context = buildPluginContext(config, observability, llm.value, ids);

  const registration = await plugin.register(context);
  if (!registration.ok) return registration;

  const registry = new OperationRegistry();
  const registered = registry.registerAll('finops' as PluginId, registration.value.operations);
  if (!registered.ok) return registered;

  const widgets = new WidgetRegistry();
  const widgetsAdded = widgets.registerAll('finops' as PluginId, registration.value.ui);
  if (!widgetsAdded.ok) return widgetsAdded;

  const { authz, policy } = buildSecurity(config);

  const dispatcher = new OperationDispatcher({
    registry,
    authz,
    policy,
    audit: new InMemoryAuditSink(),
    logger: observability.logger,
    metrics: observability.metrics,
    tracing: observability.tracing,
    clock: new SystemClock(),
    ids,
  });

  return ok({
    registry,
    dispatcher,
    widgets,
    logger: observability.logger,
    principal: CLI_PRINCIPAL,
  });
}

/**
 * Binds the real observability stack.
 *
 * Both logs and EMF metrics go to stderr. `EmfMetrics` defaults to stdout —
 * correct for a process whose stdout a CloudWatch agent scrapes — but this
 * process's stdout **is the report**, and an EMF document written there would
 * appear at the top of `cloudpilot report:weekly > report.md`. Where telemetry
 * goes is therefore a decision this composition root makes, not a default it
 * inherits.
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

function buildCostGateway(
  options: ContainerOptions,
  executor: AwsRequestExecutor,
): CostGatewayPort {
  if (options.source === 'sample') return new SampleCostGateway();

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
  prompt: Prompt,
): Result<LLMPort, CloudPilotError> {
  if (options.offlineSummary) {
    // A scripted model, so `--offline` produces a complete report — narrative
    // included — with no AWS account and no network. That matters for a first
    // run: the alternative is a tool nobody can try before provisioning access.
    return ok(new FakeLLM([textResponse(offlineNarrative())]));
  }

  const alias = prompt.metadata.model.alias;
  if (options.config.models[alias] === undefined) {
    return err(
      new ConfigurationError('No model configured for the alias this prompt requires', {
        context: { alias, configured: Object.keys(options.config.models) },
      }),
    );
  }

  return ok(
    new BedrockLLMAdapter({
      executor,
      converse: createBedrockConverse({ region: options.config.aws.region }),
      // The indirection that keeps every layer above this provider-agnostic.
      resolveModel: (requested: ModelAlias) => options.config.models[requested],
      defaultContext: () => ({ correlationId: crypto.randomUUID() as never }),
    }),
  );
}

/**
 * Security bindings.
 *
 * Permissive only when configuration explicitly says so — and `loadConfig`
 * refuses that combination in production, so enforcement cannot be disabled on
 * a deployed service by setting one variable.
 */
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

function buildPluginContext(
  config: PlatformConfig,
  observability: Observability,
  llm: LLMPort,
  ids: UuidIdGenerator,
): PluginContext {
  const version = SemVer.parse(PLATFORM_VERSION);
  if (!version.ok) throw new Error('Platform version is invalid');

  return createPluginContext({
    pluginId: 'finops' as PluginId,
    platformVersion: version.value,
    logger: observability.logger,
    metrics: observability.metrics,
    tracing: observability.tracing,
    clock: new SystemClock(),
    ids,
    llm,
    events: new InProcessEventBus(observability.logger),
    ...(config.security.allowInsecureLocalAuth
      ? {
          authz: new AllowAllAuthorization('I understand this disables authorization'),
          policy: new AllowAllPolicy('I understand this disables policy enforcement'),
        }
      : {}),
  });
}

/** The narrative used in offline mode, so `--offline` output is complete. */
function offlineNarrative(): string {
  return [
    '### Biggest spending',
    '',
    'Amazon EC2 dominates the bill at $412.60, 48.5% of total spend. Amazon RDS',
    'follows at $198.30 (23.3%). Together they account for roughly three quarters',
    'of the period.',
    '',
    '### Largest increases',
    '',
    'Amazon EC2 rose $86.20 (+26.4%) against the previous period, the largest',
    'single movement. Amazon S3 increased $12.40 (+18.9%). AWS Lambda appeared',
    'this period at $8.90 with no prior spend.',
    '',
    '### Optimisation opportunities',
    '',
    '- **Amazon EC2 — $412.60, up 26.4%.** The increase is concentrated enough to',
    '  be worth attributing. Check for instances launched during the period that',
    '  were intended to be short-lived.',
    '- **Amazon RDS — $198.30, flat.** Steady spend of this size is a candidate',
    '  for a reservation or savings plan if the workload is long-lived.',
    '',
    '_This summary was generated in offline mode from sample data._',
  ].join('\n');
}
