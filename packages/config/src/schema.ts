import { z } from 'zod';

/**
 * Platform configuration schemas.
 *
 * Every value the platform reads from its environment is declared here, with
 * the type it must be and — where one is safe — a default. Nothing downstream
 * parses a string, and nothing downstream reads `process.env`.
 */

/** A value to be fetched from a secret store rather than read inline. */
export const SECRET_PREFIX = 'secret://';

const nodeEnvSchema = z.enum(['development', 'test', 'production']).default('development');

const logLevelSchema = z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info');

const awsSchema = z.object({
  region: z.string().min(1).default('us-east-1'),
  /**
   * Ceiling on billable provider requests per operation.
   *
   * Cost Explorer bills $0.01 per request, so an unbounded query is a spending
   * decision, not just a latency one.
   */
  maxRequestsPerOperation: z.coerce.number().int().positive().default(25),
  requestTimeoutMs: z.coerce.number().int().positive().default(15_000),
});

/**
 * Logical model aliases.
 *
 * A plugin names `reasoning`; this is where that becomes a vendor model id. The
 * indirection is what keeps every layer above provider-agnostic, so it lives in
 * configuration rather than in code.
 */
const modelsSchema = z.record(z.string(), z.string().min(1)).default({
  reasoning: 'anthropic.claude-sonnet-4',
  fast: 'anthropic.claude-haiku-4-5',
});

const observabilitySchema = z.object({
  logLevel: logLevelSchema,
  /** Human-readable logs for a terminal; JSON everywhere else. */
  prettyLogs: z.coerce.boolean().default(false),
  serviceName: z.string().min(1).default('cloudpilot'),
  tracingEnabled: z.coerce.boolean().default(true),
  /** Emits CloudWatch EMF on stdout. Off outside AWS, where nothing consumes it. */
  metricsEnabled: z.coerce.boolean().default(false),
});

/**
 * Resources a deployment binds to.
 *
 * Names, never ARNs and never credentials: the SDK resolves identity from the
 * execution role, and a name is all an adapter needs. Absent means the
 * corresponding port keeps its in-memory binding, which is what lets the same
 * build run offline and deployed without a code change.
 */
const resourcesSchema = z.object({
  /** DynamoDB table backing `CachePort`. Absent → in-memory cache. */
  cacheTable: z.string().min(1).optional(),
  /** S3 bucket backing `StoragePort`. Absent → in-memory storage. */
  reportsBucket: z.string().min(1).optional(),
  /** CloudWatch log group backing `AuditPort`. Absent → in-memory audit sink. */
  auditLogGroup: z.string().min(1).optional(),
});

const securitySchema = z.object({
  /**
   * Permits the allow-all authorization and policy bindings.
   *
   * Refused in production by `loadConfig`, so a deployment cannot disable
   * enforcement by setting one variable.
   */
  allowInsecureLocalAuth: z.coerce.boolean().default(false),
});

/**
 * Every group carries `.default({})`.
 *
 * Without it a nested object is only constructed when at least one of its
 * variables is set, so its members' defaults never apply — and a deployment
 * with no environment at all fails to start complaining that `aws` is
 * required. Defaults must compose from the root down, not just within a group.
 */
export const platformConfigSchema = z.object({
  nodeEnv: nodeEnvSchema,
  aws: awsSchema.default({}),
  models: modelsSchema,
  observability: observabilitySchema.default({}),
  security: securitySchema.default({}),
  resources: resourcesSchema.default({}),
});

export type PlatformConfig = z.infer<typeof platformConfigSchema>;
export type AwsConfig = z.infer<typeof awsSchema>;
export type ObservabilityConfig = z.infer<typeof observabilitySchema>;
export type SecurityConfig = z.infer<typeof securitySchema>;

/**
 * Maps environment variable names onto the config shape.
 *
 * Kept as data rather than scattered reads so the full set of variables the
 * platform understands is enumerable — which is what makes a useful `--help`,
 * a deployment checklist and a "you set FOO but we read BAR" diagnostic
 * possible.
 */
export const ENV_MAPPING: Readonly<Record<string, string>> = {
  NODE_ENV: 'nodeEnv',
  AWS_REGION: 'aws.region',
  CLOUDPILOT_MAX_REQUESTS: 'aws.maxRequestsPerOperation',
  CLOUDPILOT_REQUEST_TIMEOUT_MS: 'aws.requestTimeoutMs',
  CLOUDPILOT_MODEL_REASONING: 'models.reasoning',
  CLOUDPILOT_MODEL_FAST: 'models.fast',
  CLOUDPILOT_LOG_LEVEL: 'observability.logLevel',
  CLOUDPILOT_PRETTY_LOGS: 'observability.prettyLogs',
  CLOUDPILOT_SERVICE_NAME: 'observability.serviceName',
  CLOUDPILOT_TRACING_ENABLED: 'observability.tracingEnabled',
  CLOUDPILOT_METRICS_ENABLED: 'observability.metricsEnabled',
  CLOUDPILOT_ALLOW_INSECURE_LOCAL_AUTH: 'security.allowInsecureLocalAuth',
  CLOUDPILOT_CACHE_TABLE: 'resources.cacheTable',
  CLOUDPILOT_REPORTS_BUCKET: 'resources.reportsBucket',
  CLOUDPILOT_AUDIT_LOG_GROUP: 'resources.auditLogGroup',
};

/**
 * Config paths whose values must never be logged or echoed.
 *
 * Nothing in the current schema is secret, but the list exists — and is
 * enforced by `redactConfig` — so adding a credential-bearing field cannot
 * silently start leaking it into a startup log.
 */
export const SENSITIVE_PATHS: readonly string[] = ['models'];
