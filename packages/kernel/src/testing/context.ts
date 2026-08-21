import { ConfigurationError, SemVer, err, ok } from '@cloudpilot/shared';
import type { JsonValue, Namespace, PluginId } from '@cloudpilot/types';

import {
  FakeEmbedding,
  FakeLLM,
  InMemoryAgentMemory,
  InMemoryVectorStore,
} from '../adapters/memory/ai.js';
import { InMemoryCache, InMemoryStorage } from '../adapters/memory/data.js';
import { InMemoryNotifier, InProcessEventBus } from '../adapters/memory/messaging.js';
import { InMemoryLogger, InMemoryMetrics, NoOpTracer } from '../adapters/memory/observability.js';
import {
  FixedClock,
  SequentialIdGenerator,
  StaticFeatureFlags,
} from '../adapters/memory/platform.js';
import { InMemoryScheduler } from '../adapters/memory/scheduling.js';
import { InMemoryToolClient } from '../adapters/memory/tools.js';
import {
  AllowAllAuthorization,
  AllowAllPolicy,
  InMemoryAuditSink,
  InMemorySecrets,
} from '../adapters/memory/security.js';
import type { PortToken } from '../ports/token.js';
import type { PluginContext } from '../plugin/context.js';

/** Every in-memory adapter behind a test context, exposed for assertions. */
export interface TestHarness {
  readonly context: PluginContext;
  readonly llm: FakeLLM;
  readonly storage: InMemoryStorage;
  readonly cache: InMemoryCache;
  readonly events: InProcessEventBus;
  readonly notifier: InMemoryNotifier;
  readonly scheduler: InMemoryScheduler;
  readonly audit: InMemoryAuditSink;
  readonly logger: InMemoryLogger;
  readonly metrics: InMemoryMetrics;
  readonly clock: FixedClock;
  readonly vectors: InMemoryVectorStore;
  readonly memory: InMemoryAgentMemory;
  readonly tools: InMemoryToolClient;
}

export interface TestContextOptions {
  readonly pluginId?: string;
  readonly platformVersion?: string;
  /** Frozen instant, so time-dependent behaviour is reproducible. */
  readonly now?: string;
  readonly config?: Readonly<Record<string, JsonValue>>;
  readonly flags?: Readonly<Record<string, JsonValue>>;
  readonly secrets?: Readonly<Record<string, string>>;
  /** Extra host-bound ports a plugin declared for itself. */
  readonly bindings?: ReadonlyMap<string, unknown>;
}

/**
 * Builds a fully wired `PluginContext` backed entirely by in-memory adapters.
 *
 * Exists so a plugin's tests need no AWS account, no credentials, no network
 * and no LLM provider — the practical proof that the port layer achieved what
 * it was designed for. Plugin authors use this too, which is why it ships from
 * `@cloudpilot/kernel/testing` rather than living in the kernel's own tests.
 *
 * Authorization and policy are permissive here **only** because a test asserting
 * business behaviour should not have to configure a policy engine. Tests that
 * are about enforcement bind the deny-all adapters explicitly.
 */
export function createTestHarness(options: TestContextOptions = {}): TestHarness {
  const pluginId = (options.pluginId ?? 'test') as PluginId;
  const namespace = pluginId as unknown as Namespace;

  const platformVersion = SemVer.parse(options.platformVersion ?? '0.1.0');
  if (!platformVersion.ok) throw new Error('Invalid platform version in test options');

  const logger = new InMemoryLogger();
  const clock = new FixedClock(options.now ?? '2026-08-05T00:00:00.000Z');

  const llm = new FakeLLM();
  const storage = new InMemoryStorage();
  const cache = new InMemoryCache(() => clock.epochMillis());
  const events = new InProcessEventBus(logger);
  const notifier = new InMemoryNotifier();
  const scheduler = new InMemoryScheduler();
  const audit = new InMemoryAuditSink();
  const metrics = new InMemoryMetrics();
  const vectors = new InMemoryVectorStore();
  const memory = new InMemoryAgentMemory();
  const tools = new InMemoryToolClient();

  const configValues = options.config ?? {};
  const bindings = options.bindings ?? new Map<string, unknown>();

  const context: PluginContext = {
    pluginId,
    platformVersion: platformVersion.value,
    namespace,
    config: {
      get: <T extends JsonValue>(key: string, fallback: T): T =>
        (configValues[key] as T | undefined) ?? fallback,
      has: (key: string): boolean => key in configValues,
    },
    ai: { llm, embeddings: new FakeEmbedding(), vectors, memory },
    data: { storage, cache },
    messaging: { events, notifications: notifier },
    scheduling: { scheduler },
    security: {
      secrets: new InMemorySecrets(options.secrets ?? {}),
      authz: new AllowAllAuthorization('I understand this disables authorization'),
      policy: new AllowAllPolicy('I understand this disables policy enforcement'),
      audit,
    },
    observability: { logger, metrics, tracing: new NoOpTracer() },
    platform: {
      clock,
      flags: new StaticFeatureFlags(options.flags ?? {}),
      ids: new SequentialIdGenerator(),
    },
    tools,
    resolve: <T>(token: PortToken<T>) => {
      const bound = bindings.get(token.key);
      if (bound === undefined) {
        return err(
          new ConfigurationError('Port is not bound in this test harness', {
            context: { port: token.key },
          }),
        );
      }
      return ok(bound as T);
    },
    optional: <T>(token: PortToken<T>): T | undefined => bindings.get(token.key) as T | undefined,
  };

  return {
    context,
    llm,
    storage,
    cache,
    events,
    notifier,
    scheduler,
    audit,
    logger,
    metrics,
    clock,
    vectors,
    memory,
    tools,
  };
}
