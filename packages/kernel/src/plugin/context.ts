import type { CloudPilotError, SemVer } from '@cloudpilot/shared';
import type { JsonValue, Namespace, PluginId, Result } from '@cloudpilot/types';

import type { EmbeddingPort, LLMPort, MemoryPort, VectorStorePort } from '../ports/ai.js';
import type { CachePort, StoragePort } from '../ports/data.js';
import type { EventBusPort, NotificationPort } from '../ports/messaging.js';
import type { LoggerPort, MetricsPort, TracingPort } from '../ports/observability.js';
import type { ClockPort, FeatureFlagPort, IdGeneratorPort } from '../ports/platform.js';
import type { SchedulerPort } from '../ports/scheduling.js';
import type { AuditPort, AuthorizationPort, PolicyPort, SecretsPort } from '../ports/security.js';
import type { PortToken } from '../ports/token.js';
import type { ToolClientPort } from '../ports/tools.js';

/** Namespaced, pre-validated configuration for one plugin. */
export interface PluginConfig {
  get<T extends JsonValue>(key: string, fallback: T): T;
  has(key: string): boolean;
}

/**
 * Everything a plugin is permitted to see, and nothing more.
 *
 * Grouped by concern rather than flattened: nineteen sibling properties would be
 * unnavigable, and the grouping mirrors how ports are catalogued. Unused groups
 * cost nothing — in-memory defaults are constructed lazily.
 */
export interface PluginContext {
  readonly pluginId: PluginId;
  readonly platformVersion: SemVer;
  /** Pre-scoped to this plugin; `StoragePort` and `CachePort` calls cannot escape it. */
  readonly namespace: Namespace;
  readonly config: PluginConfig;

  readonly ai: {
    readonly llm: LLMPort;
    readonly embeddings: EmbeddingPort;
    readonly vectors: VectorStorePort;
    readonly memory: MemoryPort;
  };

  readonly data: {
    readonly storage: StoragePort;
    readonly cache: CachePort;
  };

  readonly messaging: {
    readonly events: EventBusPort;
    readonly notifications: NotificationPort;
  };

  readonly scheduling: {
    readonly scheduler: SchedulerPort;
  };

  readonly security: {
    readonly secrets: SecretsPort;
    readonly authz: AuthorizationPort;
    readonly policy: PolicyPort;
    readonly audit: AuditPort;
  };

  readonly observability: {
    readonly logger: LoggerPort;
    readonly metrics: MetricsPort;
    readonly tracing: TracingPort;
  };

  readonly platform: {
    readonly clock: ClockPort;
    readonly flags: FeatureFlagPort;
    readonly ids: IdGeneratorPort;
  };

  /**
   * Client-side tool access.
   *
   * Always the client, never the server: the process holding cloud credentials
   * is a separate one, and handing a plugin the server side would collapse that
   * boundary into a naming convention.
   */
  readonly tools: ToolClientPort;

  /**
   * Resolves a port the plugin declared in `requiredPorts`.
   *
   * Fails rather than throwing for an undeclared or unbound token, so a wiring
   * mistake surfaces as a handled error at load time rather than a
   * `TypeError: undefined is not a function` on a request path.
   */
  resolve<T>(token: PortToken<T>): Result<T, CloudPilotError>;

  /** Resolves an optional port. `undefined` means "declared, not bound" — degrade, do not fail. */
  optional<T>(token: PortToken<T>): T | undefined;
}
