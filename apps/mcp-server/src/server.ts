import {
  AwsCostExplorerGateway,
  AwsRequestExecutor,
  createCostExplorerSend,
} from '@cloudpilot/aws';
import type { CostGatewayPort } from '@cloudpilot/cloud';
import type { PlatformConfig } from '@cloudpilot/config';
import {
  AllowAllAuthorization,
  AllowAllPolicy,
  DenyAllAuthorization,
  DenyAllPolicy,
  InMemoryAuditSink,
  SystemClock,
  UuidIdGenerator,
  type AuthorizationPort,
  type PolicyPort,
  type Principal,
} from '@cloudpilot/kernel';
import { EmfMetrics, OtelTracing, StructuredLogger } from '@cloudpilot/logging';
import { McpToolServer } from '@cloudpilot/mcp/server';
import {
  GatewayCostDataAdapter,
  MarkdownReportRenderer,
  createFinOpsPlugin,
} from '@cloudpilot/plugin-finops';
import { ExternalServiceError, err, ok, type CloudPilotError } from '@cloudpilot/shared';
import type { PluginId, Result } from '@cloudpilot/types';
import { OperationDispatcher, OperationRegistry, toMcpTools } from '@cloudpilot/transport';

import { buildPluginContext } from './context.js';

export interface McpServerOptions {
  /** Validated once at startup. Never re-read below this file. */
  readonly config: PlatformConfig;
  /** Substituted in tests so the server can be exercised without credentials. */
  readonly gateway?: CostGatewayPort;
}

/**
 * The identity tool calls are attributed to.
 *
 * MCP has no user concept — the server is invoked by an agent runtime, not a
 * person — so authorization and audit still have a subject rather than
 * degrading silently to anonymous.
 */
const MCP_PRINCIPAL: Principal = {
  id: 'mcp-server',
  type: 'agent',
  roles: ['cost-reader'],
};

/**
 * Builds the MCP server.
 *
 * Every tool it hosts comes from a loaded plugin's operations, so adding a
 * capability adds tools here without this file changing — and every tool call
 * runs the shared dispatch pipeline, meaning an MCP tool is no less validated,
 * authorized, policy-checked or audited than the REST route beside it.
 */
export async function createMcpServer(
  options: McpServerOptions,
): Promise<Result<McpToolServer, CloudPilotError>> {
  const { config } = options;

  // Logs on stderr, always: stdout carries the JSON-RPC stream, and a stray
  // line there corrupts the protocol.
  const logger = new StructuredLogger({
    level: config.observability.logLevel,
    serviceName: config.observability.serviceName,
  });
  // Metrics on stderr for the same reason as logs: an EMF document on stdout
  // would land in the middle of the JSON-RPC stream and break the protocol.
  // `EmfMetrics` defaults to stdout, which is right only for a process whose
  // stdout a CloudWatch agent scrapes — this one's belongs to MCP.
  const metrics = new EmfMetrics({
    defaultDimensions: { service: config.observability.serviceName },
    enabled: config.observability.metricsEnabled,
    write: (line) => {
      process.stderr.write(`${line}\n`);
    },
  });
  const tracing = new OtelTracing({
    serviceName: config.observability.serviceName,
    enabled: config.observability.tracingEnabled,
  });
  const clock = new SystemClock();
  const ids = new UuidIdGenerator();

  const executor = new AwsRequestExecutor({
    logger,
    metrics,
    tracing,
    region: config.aws.region,
  });

  const gateway =
    options.gateway ??
    new AwsCostExplorerGateway({
      executor,
      send: createCostExplorerSend({
        region: config.aws.region,
        requestTimeoutMs: config.aws.requestTimeoutMs,
      }),
      defaultMaxRequests: config.aws.maxRequestsPerOperation,
    });

  // The summariser is deliberately absent from this process: narrative
  // generation belongs to whoever consumes the data, and giving the
  // credential-holding server an LLM binding would widen its blast radius for
  // no benefit. Tools here return data; the summary is produced upstream.
  const plugin = createFinOpsPlugin({
    costData: new GatewayCostDataAdapter(gateway, ids),
    renderer: new MarkdownReportRenderer(),
    summarizer: {
      summarize: () =>
        Promise.resolve(
          err(
            new ExternalServiceError('Summarisation is not available in the MCP server process', {
              context: { hint: 'call the report operation from the CLI or web BFF instead' },
            }),
          ),
        ),
    },
  });

  const context = buildPluginContext({ logger, metrics, tracing, clock, ids });

  const registration = await plugin.register(context);
  if (!registration.ok) return registration;

  const registry = new OperationRegistry();
  const registered = registry.registerAll('finops' as PluginId, registration.value.operations);
  if (!registered.ok) return registered;

  const { authz, policy } = buildSecurity(config);

  const dispatcher = new OperationDispatcher({
    registry,
    authz,
    policy,
    audit: new InMemoryAuditSink(),
    logger,
    metrics,
    tracing,
    clock,
    ids,
  });

  const server = new McpToolServer({
    info: { name: 'cloudpilot-finops', version: '0.1.0' },
    logger,
    metrics,
  });

  const tools = toMcpTools({ registry, dispatcher, principal: MCP_PRINCIPAL });

  const added = server.registerAll(tools);
  if (!added.ok) return added;

  return ok(server);
}

/**
 * Security bindings.
 *
 * This process holds cloud credentials, so its defaults matter more than
 * anywhere else. Production denies unless a real provider is configured;
 * development is permissive, and says so.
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
