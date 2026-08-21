import { ConfigurationError, err, ok, type SemVer } from '@cloudpilot/shared';
import type { JsonValue, Namespace, PluginId } from '@cloudpilot/types';

import { FakeEmbedding, InMemoryAgentMemory, InMemoryVectorStore } from '../adapters/memory/ai.js';
import { InMemoryCache, InMemoryStorage } from '../adapters/memory/data.js';
import { InMemoryNotifier, InProcessEventBus } from '../adapters/memory/messaging.js';
import { NoOpTracer } from '../adapters/memory/observability.js';
import { StaticFeatureFlags } from '../adapters/memory/platform.js';
import { InMemoryScheduler } from '../adapters/memory/scheduling.js';
import {
  DenyAllAuthorization,
  DenyAllPolicy,
  InMemoryAuditSink,
  InMemorySecrets,
} from '../adapters/memory/security.js';
import { InMemoryToolClient } from '../adapters/memory/tools.js';
import type { EmbeddingPort, LLMPort, MemoryPort, VectorStorePort } from '../ports/ai.js';
import type { CachePort, StoragePort } from '../ports/data.js';
import type { EventBusPort, NotificationPort } from '../ports/messaging.js';
import type { LoggerPort, MetricsPort, TracingPort } from '../ports/observability.js';
import type { ClockPort, FeatureFlagPort, IdGeneratorPort } from '../ports/platform.js';
import type { SchedulerPort } from '../ports/scheduling.js';
import type { AuditPort, AuthorizationPort, PolicyPort, SecretsPort } from '../ports/security.js';
import type { PortToken } from '../ports/token.js';
import type { ToolClientPort } from '../ports/tools.js';
import type { PluginConfig, PluginContext } from './context.js';

/**
 * Ports a composition root binds.
 *
 * Only the five with no sensible default are required. Everything else falls
 * back to an in-memory adapter, so a host wires what it actually has rather
 * than restating the whole port catalogue — and a plugin still sees a complete
 * context regardless.
 */
export interface PluginContextBindings {
  readonly pluginId: PluginId;
  readonly platformVersion: SemVer;
  readonly logger: LoggerPort;
  readonly metrics: MetricsPort;
  readonly clock: ClockPort;
  readonly ids: IdGeneratorPort;

  readonly config?: Readonly<Record<string, JsonValue>>;
  readonly llm?: LLMPort;
  readonly embeddings?: EmbeddingPort;
  readonly vectors?: VectorStorePort;
  readonly memory?: MemoryPort;
  readonly storage?: StoragePort;
  readonly cache?: CachePort;
  readonly events?: EventBusPort;
  readonly notifications?: NotificationPort;
  readonly scheduler?: SchedulerPort;
  readonly secrets?: SecretsPort;
  readonly authz?: AuthorizationPort;
  readonly policy?: PolicyPort;
  readonly audit?: AuditPort;
  readonly tracing?: TracingPort;
  readonly flags?: FeatureFlagPort;
  readonly tools?: ToolClientPort;
  /** Host-bound ports a plugin declared for itself, keyed by token. */
  readonly extra?: ReadonlyMap<string, unknown>;
}

/**
 * Assembles a `PluginContext` from what a host has bound.
 *
 * Lives here rather than in each composition root because every host needs one
 * and duplicating it would let the CLI, the MCP server and the web BFF drift —
 * so a plugin would behave differently depending on which process loaded it,
 * which is precisely what the plugin contract exists to prevent.
 *
 * Security ports default to **deny**: an unbound authorization or policy port
 * must never read as permission granted, and a host that means to be permissive
 * has to say so explicitly.
 */
export function createPluginContext(bindings: PluginContextBindings): PluginContext {
  const namespace = bindings.pluginId as unknown as Namespace;
  const configValues = bindings.config ?? {};
  const extra = bindings.extra ?? new Map<string, unknown>();

  const config: PluginConfig = {
    get: <T extends JsonValue>(key: string, fallback: T): T =>
      (configValues[key] as T | undefined) ?? fallback,
    has: (key: string): boolean => key in configValues,
  };

  return {
    pluginId: bindings.pluginId,
    platformVersion: bindings.platformVersion,
    namespace,
    config,

    ai: {
      // An unbound LLM fails on use rather than at wiring time: a plugin that
      // never summarises anything should still load in a host with no model
      // configured.
      llm: bindings.llm ?? unboundLlm(),
      embeddings: bindings.embeddings ?? new FakeEmbedding(),
      vectors: bindings.vectors ?? new InMemoryVectorStore(),
      memory: bindings.memory ?? new InMemoryAgentMemory(),
    },

    data: {
      storage: bindings.storage ?? new InMemoryStorage(),
      cache: bindings.cache ?? new InMemoryCache(),
    },

    messaging: {
      events: bindings.events ?? new InProcessEventBus(bindings.logger),
      notifications: bindings.notifications ?? new InMemoryNotifier(),
    },

    scheduling: { scheduler: bindings.scheduler ?? new InMemoryScheduler() },

    security: {
      secrets: bindings.secrets ?? new InMemorySecrets(),
      authz: bindings.authz ?? new DenyAllAuthorization(),
      policy: bindings.policy ?? new DenyAllPolicy(),
      audit: bindings.audit ?? new InMemoryAuditSink(),
    },

    observability: {
      logger: bindings.logger,
      metrics: bindings.metrics,
      tracing: bindings.tracing ?? new NoOpTracer(),
    },

    platform: {
      clock: bindings.clock,
      flags: bindings.flags ?? new StaticFeatureFlags(),
      ids: bindings.ids,
    },

    tools: bindings.tools ?? new InMemoryToolClient(),

    resolve: <T>(token: PortToken<T>) => {
      const bound = extra.get(token.key);
      if (bound === undefined) {
        return err(
          new ConfigurationError('Port is not bound by this host', {
            context: { port: token.key, plugin: bindings.pluginId },
          }),
        );
      }
      return ok(bound as T);
    },

    optional: <T>(token: PortToken<T>): T | undefined => extra.get(token.key) as T | undefined,
  };
}

/** An LLM binding that fails clearly rather than pretending to work. */
function unboundLlm(): LLMPort {
  const failure = () =>
    Promise.resolve(
      err(
        new ConfigurationError('No language model is bound in this host', {
          context: { hint: 'bind an LLMPort at the composition root' },
        }),
      ),
    );

  return {
    complete: failure,
    stream: async function* () {
      // Yields nothing: a caller streaming from an unbound model gets an empty
      // result rather than a hang.
    },
  };
}
