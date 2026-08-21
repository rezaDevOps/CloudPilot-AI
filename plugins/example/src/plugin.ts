import {
  CACHE_PORT,
  STORAGE_PORT,
  defineOperation,
  defineSubscription,
  healthFromChecks,
  type HealthCheck,
  type LifecycleResult,
  type PluginContext,
  type PluginDefinition,
  type PluginRegistration,
} from '@cloudpilot/kernel';
import { SemVer, ValidationError, err, ok } from '@cloudpilot/shared';
import type { OperationId, PluginId, Result } from '@cloudpilot/types';
import { z } from 'zod';

/**
 * The reference plugin, and a permanent CI fixture.
 *
 * It exists to make the architecture's central claim falsifiable: adding a
 * capability must require **only** a new directory plus one manifest line, with
 * no edit to any platform package. If that ever stops being true, this plugin
 * stops building and CI fails.
 *
 * It also demonstrates the full contract — every lifecycle hook, health
 * reporting, an operation exposed over multiple transports, an event
 * subscription with a consumer-declared schema, a schedule and a UI
 * contribution — without depending on AWS, a framework or another plugin.
 */

function semver(value: string): SemVer {
  const parsed = SemVer.parse(value);
  if (!parsed.ok) throw new Error(`example plugin has an invalid version: ${value}`);
  return parsed.value;
}

const echoInput = z.object({
  message: z.string().min(1).describe('Text to echo back'),
});

const echoOutput = z.object({
  message: z.string(),
  echoedAt: z.string(),
});

/**
 * A consumer-declared payload schema.
 *
 * Note what this does *not* do: import a type from the producing plugin. The
 * shape is asserted at runtime, which is the price of having no compile-time
 * coupling between capabilities.
 */
const observedEventSchema = z.object({
  total: z.number(),
});

const STATE_KEY = 'lifecycle-state';

const stateSchema = z.object({
  installedVersion: z.string(),
  startCount: z.number(),
});

export const examplePlugin: PluginDefinition = {
  id: 'example' as PluginId,
  name: 'Example Plugin',
  version: semver('1.0.0'),
  description: 'Reference plugin demonstrating the CloudPilot plugin contract',
  author: { name: 'CloudPilot AI', url: 'https://github.com/cloudpilot-ai' },
  license: 'Apache-2.0',
  minimumPlatformVersion: semver('0.1.0'),

  requiredPorts: [STORAGE_PORT],
  optionalPorts: [CACHE_PORT],

  permissions: [
    {
      action: 'storage:write',
      reason: 'Persists lifecycle state so upgrades can be detected across restarts',
    },
  ],

  capabilities: [
    {
      id: 'example.echo',
      kind: 'operation',
      summary: 'Echoes a message back, to verify transport wiring end to end',
    },
  ],

  transports: ['rest', 'mcp', 'cli'],

  async onUpgrade(context: PluginContext, from: SemVer): LifecycleResult {
    context.observability.logger.info('Migrating example plugin state', {
      from: from.toString(),
      to: this.version.toString(),
    });
    return await Promise.resolve(ok(undefined));
  },

  async onLoad(context: PluginContext): LifecycleResult {
    // Fail fast on bad configuration, while the failure is still cheap and
    // unambiguously attributable to this plugin.
    const greeting = context.config.get('greeting', 'hello');
    if (typeof greeting !== 'string' || greeting.length === 0) {
      return err(new ValidationError('example.greeting must be a non-empty string'));
    }

    return await Promise.resolve(ok(undefined));
  },

  register(context: PluginContext): Promise<Result<PluginRegistration, never>> {
    // Pure: builds descriptors only. No I/O happens here, which is what lets the
    // host enumerate operations without starting the plugin.
    const registration: PluginRegistration = {
      agents: [],

      operations: [
        defineOperation({
          id: 'example.echo' as OperationId,
          summary: 'Echoes the supplied message back to the caller',
          kind: 'query',
          input: echoInput,
          output: echoOutput,
          auth: 'required',
          // One definition, three transports. The handler knows about none of them.
          exposure: {
            rest: { method: 'GET', path: '/echo' },
            mcp: { toolName: 'example_echo', readOnlyHint: true },
            cli: { command: 'echo' },
          },
          handle: (input, operationContext) =>
            Promise.resolve(
              ok({
                message: `${context.config.get('greeting', 'hello')}: ${input.message}`,
                echoedAt: operationContext.correlationId,
              }),
            ),
        }),
      ],

      subscriptions: [
        defineSubscription({
          eventName: 'example.thing.happened',
          version: 1,
          schema: observedEventSchema,
          handle: (payload, _event, handlerContext) => {
            handlerContext.logger.info('Observed event', { total: payload.total });
            return Promise.resolve(ok(undefined));
          },
        }),
      ],

      schedules: [
        {
          name: 'example-heartbeat',
          trigger: { kind: 'cron', expression: '0 * * * ? *', timezone: 'UTC' },
          operationId: 'example.echo',
          input: { message: 'heartbeat' },
          enabled: false,
          description: 'Demonstrates schedule registration; disabled by default',
        },
      ],

      // A widget is pure metadata: what it is, who may see it, and where it
      // renders well. No component, no markup — `packages/ui` binds a component
      // per category, which is what keeps this plugin framework-free.
      ui: [
        {
          id: 'example.echo-tile',
          version: 1,
          title: 'Example',
          description: 'Echoes a fixed message, proving the widget pipeline end to end',
          category: 'metric',
          permissions: ['example.echo'],
          supportedLayouts: ['compact', 'standard'],
          supportedThemes: ['light', 'dark'],
          slot: 'dashboard',
          operationId: 'example.echo' as OperationId,
          params: { message: 'ping' },
          order: 100,
        },
      ],
    };

    return Promise.resolve(ok(registration));
  },

  async onStart(context: PluginContext): LifecycleResult {
    const existing = await context.data.storage.get(context.namespace, STATE_KEY, stateSchema);
    if (!existing.ok) return existing;

    const startCount = (existing.value?.startCount ?? 0) + 1;

    return await context.data.storage.put(context.namespace, STATE_KEY, {
      installedVersion: this.version.toString(),
      startCount,
    });
  },

  async onStop(context: PluginContext): LifecycleResult {
    // Idempotent: writes nothing and holds no resources, so being called twice
    // — which happens when startup crashes partway — is harmless.
    context.observability.logger.info('Example plugin stopped');
    return await Promise.resolve(ok(undefined));
  },

  async health(context: PluginContext) {
    const checks: HealthCheck[] = [];

    const state = await context.data.storage.get(context.namespace, STATE_KEY, stateSchema);
    checks.push({
      name: 'storage',
      status: state.ok ? 'healthy' : 'unhealthy',
      ...(state.ok ? {} : { message: state.error.message }),
    });

    // An unbound optional port is a degradation, not a failure: the plugin
    // still serves correct results, just without caching.
    const cache = context.optional(CACHE_PORT);
    checks.push({
      name: 'cache',
      status: cache === undefined ? 'degraded' : 'healthy',
      ...(cache === undefined ? { message: 'Optional cache port is not bound' } : {}),
    });

    return healthFromChecks(checks, context.platform.clock.now());
  },
};

export default examplePlugin;
