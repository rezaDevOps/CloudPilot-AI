/**
 * `@cloudpilot/kernel` — the Plugin SDK.
 *
 * The entire contract surface a plugin is permitted to see. If something is not
 * reachable from here, a plugin cannot use it.
 *
 * This package owns **every** port interface in the platform; every other
 * package is an adapter. It imports no SDK, no cloud provider and no framework,
 * which is what keeps the whole plugin layer unit-testable with zero
 * credentials.
 */

// ── Ports ───────────────────────────────────────────────────────────────────
export { createPortToken } from './ports/token.js';
export type { PortOf, PortToken } from './ports/token.js';
export type { PortResult } from './ports/common.js';

export { EMBEDDING_PORT, LLM_PORT, MEMORY_PORT, VECTOR_STORE_PORT } from './ports/ai.js';
export type {
  EmbeddingPort,
  InvocationBudget,
  LLMChunk,
  LLMContentBlock,
  LLMMessage,
  LLMPort,
  LLMRequest,
  LLMResponse,
  LLMRole,
  LLMStopReason,
  LLMToolSpec,
  MemoryEntry,
  MemoryPort,
  MetadataFilter,
  RecallQuery,
  ScoredMatch,
  SessionId,
  TokenUsage,
  Vector,
  VectorQuery,
  VectorRecord,
  VectorStorePort,
} from './ports/ai.js';

export { CACHE_PORT, STORAGE_PORT } from './ports/data.js';
export type { CachePort, StoragePort } from './ports/data.js';

export { defineSubscription, EVENT_BUS_PORT, NOTIFICATION_PORT } from './ports/messaging.js';
export type {
  DomainEvent,
  EventBusPort,
  EventHandlerContext,
  EventSubscription,
  NotificationChannel,
  NotificationMessage,
  NotificationPort,
  NotificationSeverity,
  NotificationTarget,
} from './ports/messaging.js';

export { SCHEDULER_PORT } from './ports/scheduling.js';
export type {
  ScheduleDefinition,
  ScheduleHandle,
  ScheduleTrigger,
  SchedulerPort,
} from './ports/scheduling.js';

export {
  AUDIT_PORT,
  AUTHENTICATION_PORT,
  AUTHORIZATION_PORT,
  POLICY_PORT,
  SECRETS_PORT,
  TENANT_RESOLVER_PORT,
} from './ports/security.js';
export type {
  AuditEvent,
  AuditOutcome,
  AuditPort,
  AuthenticationPort,
  AuthenticationRequest,
  AuthorizationPort,
  AuthzDecision,
  Obligation,
  PolicyDecision,
  PolicyPort,
  PolicyRequest,
  Principal,
  PrincipalContext,
  ResourceRef,
  SecretRef,
  SecretsPort,
  SecretValue,
  TenantResolverPort,
} from './ports/security.js';

export { LOGGER_PORT, METRICS_PORT, TRACING_PORT } from './ports/observability.js';
export type {
  LogFields,
  LoggerPort,
  LogLevel,
  MetricDimensions,
  MetricsPort,
  MetricUnit,
  Span,
  SpanAttributes,
  TraceContext,
  TracingPort,
} from './ports/observability.js';

export { TOOL_CLIENT_PORT } from './ports/tools.js';
export type { ToolCallResult, ToolClientPort, ToolDescriptor } from './ports/tools.js';

export { CLOCK_PORT, FEATURE_FLAG_PORT, ID_GENERATOR_PORT } from './ports/platform.js';
export type { ClockPort, FeatureFlagPort, FlagContext, IdGeneratorPort } from './ports/platform.js';

// ── Plugin runtime ──────────────────────────────────────────────────────────
export type {
  Capability,
  CapabilityKind,
  Permission,
  PluginAuthor,
  PluginManifest,
  TransportKind,
} from './plugin/manifest.js';

export type {
  LifecycleResult,
  PluginDefinition,
  PluginRegistration,
  PluginState,
} from './plugin/definition.js';

export type { PluginConfig, PluginContext } from './plugin/context.js';

export { createPluginContext } from './plugin/context-builder.js';
export type { PluginContextBindings } from './plugin/context-builder.js';

export { aggregateStatus, healthFromChecks, healthy } from './plugin/health.js';
export type { HealthCheck, HealthStatus, PluginHealth } from './plugin/health.js';

export type { Agent, AgentInput, AgentOutput } from './plugin/agent.js';

export { defineOperation } from './plugin/operation.js';

export {
  WIDGET_CATEGORIES,
  WIDGET_LAYOUTS,
  WIDGET_SLOTS,
  WIDGET_THEMES,
  WidgetRegistry,
  widgetDescriptorSchema,
} from './plugin/widget.js';
export type { RegisteredWidget, WidgetQuery } from './plugin/widget.js';

export { WidgetProjectionRegistry } from './plugin/widget-projection.js';
export type { RegisteredProjection, WidgetProjection } from './plugin/widget-projection.js';

// Re-exported from `@cloudpilot/types` so plugin authors have one import for the
// whole widget vocabulary. The declarations live there because `@cloudpilot/ui`
// needs them and must not depend on the plugin runtime.
export type {
  WidgetCategory,
  WidgetDescriptor,
  WidgetLayout,
  WidgetSlot,
  WidgetTheme,
} from '@cloudpilot/types';

export {
  chartViewSchema,
  documentViewSchema,
  metricViewSchema,
  narrativeViewSchema,
  publicWidgetDescriptorSchema,
  renderedWidgetSchema,
  tableViewSchema,
  timelineViewSchema,
  widgetContentSchema,
} from './plugin/widget-view.js';
export type {
  AuthRequirement,
  HttpMethod,
  OperationContext,
  OperationDefinition,
  PolicyRequirement,
  TransportExposure,
} from './plugin/operation.js';

export {
  asPluginId,
  checkPlatformCompatibility,
  manifestSchema,
  parseManifestVersions,
  validateManifest,
} from './plugin/manifest-schema.js';
export type { ManifestValidationIssue } from './plugin/manifest-schema.js';

export { PluginHost } from './plugin/host.js';
export type { LoadedPlugin, PluginHostOptions } from './plugin/host.js';

// ── In-memory adapters ──────────────────────────────────────────────────────
export {
  FakeEmbedding,
  FakeLLM,
  InMemoryAgentMemory,
  InMemoryVectorStore,
  textResponse,
} from './adapters/memory/ai.js';
export { InMemoryCache, InMemoryStorage } from './adapters/memory/data.js';
export {
  ConsoleNotifier,
  InMemoryNotifier,
  InProcessEventBus,
} from './adapters/memory/messaging.js';
export type { CapturedNotification, RejectedEvent } from './adapters/memory/messaging.js';
export {
  InMemoryLogger,
  InMemoryMetrics,
  InMemoryTracer,
  NoOpLogger,
  NoOpTracer,
} from './adapters/memory/observability.js';
export type { CapturedLog, RecordedMetric } from './adapters/memory/observability.js';
export {
  FixedClock,
  SequentialIdGenerator,
  StaticFeatureFlags,
  SystemClock,
  UuidIdGenerator,
} from './adapters/memory/platform.js';
export { InMemoryScheduler } from './adapters/memory/scheduling.js';
export { InMemoryToolClient } from './adapters/memory/tools.js';
export type { FakeTool } from './adapters/memory/tools.js';
export {
  AllowAllAuthorization,
  AllowAllPolicy,
  createSecretValue,
  DenyAllAuthorization,
  DenyAllPolicy,
  InMemoryAuditSink,
  InMemorySecrets,
  LocalDevAuthentication,
  SingleTenantResolver,
} from './adapters/memory/security.js';

// ── Testing support ─────────────────────────────────────────────────────────
// Re-exported from the main entry point so a plugin test needs one import.
export { createTestHarness } from './testing/context.js';
export type { TestContextOptions, TestHarness } from './testing/context.js';
