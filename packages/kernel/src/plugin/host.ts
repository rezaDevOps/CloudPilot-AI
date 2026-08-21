import {
  ConfigurationError,
  err,
  isCloudPilotError,
  ok,
  toCloudPilotError,
  type CloudPilotError,
} from '@cloudpilot/shared';
import type { SemVer } from '@cloudpilot/shared';
import type { PluginId, Result } from '@cloudpilot/types';

import type { PortToken } from '../ports/token.js';
import type { PluginContext } from './context.js';
import type { PluginDefinition, PluginRegistration, PluginState } from './definition.js';
import { aggregateStatus, healthy, type HealthStatus, type PluginHealth } from './health.js';
import { checkPlatformCompatibility } from './manifest-schema.js';

/** A plugin plus everything the host tracks about it. */
export interface LoadedPlugin {
  readonly definition: PluginDefinition;
  readonly context: PluginContext;
  readonly state: PluginState;
  readonly registration?: PluginRegistration;
  readonly failure?: CloudPilotError;
}

export interface PluginHostOptions {
  readonly platformVersion: SemVer;
  /** Resolves a bound port, or `undefined` when nothing is bound. */
  readonly resolvePort: (token: PortToken<unknown>) => unknown;
  /** Builds the context injected into one plugin. */
  readonly createContext: (definition: PluginDefinition) => PluginContext;
  /** Last persisted version, for upgrade detection. `undefined` for a first install. */
  readonly previousVersionOf?: (id: PluginId) => SemVer | undefined;
}

/**
 * Orchestrates plugin lifecycle.
 *
 * Two properties matter more than the mechanics:
 *
 * **Isolation.** One plugin failing never prevents another from starting. Its
 * error is captured in `LoadedPlugin.failure` and its state becomes `failed`,
 * so a broken Security Agent cannot take FinOps down with it.
 *
 * **Determinism.** Hooks run in a fixed order and a plugin that fails at one
 * stage is skipped at every later stage, so a partially initialised plugin
 * never receives traffic.
 */
export class PluginHost {
  readonly #options: PluginHostOptions;
  readonly #plugins = new Map<PluginId, LoadedPlugin>();

  public constructor(options: PluginHostOptions) {
    this.#options = options;
  }

  public get plugins(): readonly LoadedPlugin[] {
    return [...this.#plugins.values()];
  }

  public get(id: PluginId): LoadedPlugin | undefined {
    return this.#plugins.get(id);
  }

  /**
   * Validates compatibility, resolves ports, then runs `onUpgrade` and `onLoad`.
   *
   * Everything that can be checked without executing plugin logic is checked
   * first, so the common failure modes — wrong platform version, unbound port —
   * produce a precise message rather than a downstream `TypeError`.
   */
  public async load(definition: PluginDefinition): Promise<Result<void, CloudPilotError>> {
    const id = definition.id;

    if (this.#plugins.has(id)) {
      return this.#fail(
        definition,
        new ConfigurationError('Duplicate plugin id', {
          context: { plugin: id },
        }),
      );
    }

    const compatible = checkPlatformCompatibility(definition, this.#options.platformVersion);
    if (!compatible.ok) return this.#fail(definition, compatible.error);

    const missing = definition.requiredPorts.filter(
      (token) => this.#options.resolvePort(token) === undefined,
    );
    if (missing.length > 0) {
      return this.#fail(
        definition,
        new ConfigurationError('Required ports are not bound', {
          context: { plugin: id, missing: missing.map((token) => token.key) },
        }),
      );
    }

    const context = this.#options.createContext(definition);
    this.#plugins.set(id, { definition, context, state: 'discovered' });

    const previous = this.#options.previousVersionOf?.(id);
    if (previous !== undefined && !previous.equals(definition.version)) {
      const upgraded = await this.#runHook(definition, 'onUpgrade', () =>
        definition.onUpgrade?.(context, previous),
      );
      if (!upgraded.ok) return this.#fail(definition, upgraded.error);
    }

    const loaded = await this.#runHook(definition, 'onLoad', () => definition.onLoad?.(context));
    if (!loaded.ok) return this.#fail(definition, loaded.error);

    this.#plugins.set(id, { definition, context, state: 'loaded' });
    return ok(undefined);
  }

  /**
   * Collects contributions.
   *
   * Separate from `start` so the host can enumerate operations without running
   * a plugin's side effects — what CLI `--help`, OpenAPI generation and CI
   * manifest checks rely on.
   */
  public async register(id: PluginId): Promise<Result<PluginRegistration, CloudPilotError>> {
    const entry = this.#plugins.get(id);
    if (entry?.state !== 'loaded') {
      return err(
        new ConfigurationError('Plugin is not in a registrable state', {
          context: { plugin: id, state: entry?.state ?? 'unknown' },
        }),
      );
    }

    const result = await this.#runHook(entry.definition, 'register', () =>
      entry.definition.register(entry.context),
    );
    if (!result.ok) {
      void this.#fail(entry.definition, result.error);
      return err(result.error);
    }

    const registration = result.value;
    if (registration === undefined) {
      const failure = new ConfigurationError('register() returned no registration', {
        context: { plugin: id },
      });
      void this.#fail(entry.definition, failure);
      return err(failure);
    }

    const declared = new Set(entry.definition.transports);
    const violation = findTransportViolation(registration, declared);
    if (violation !== undefined) {
      const failure = new ConfigurationError(
        'Operation is exposed over a transport the manifest does not declare',
        { context: { plugin: id, ...violation } },
      );
      void this.#fail(entry.definition, failure);
      return err(failure);
    }

    this.#plugins.set(id, { ...entry, state: 'registered', registration });
    return ok(registration);
  }

  public async start(id: PluginId): Promise<Result<void, CloudPilotError>> {
    const entry = this.#plugins.get(id);
    if (entry?.state !== 'registered') {
      return err(
        new ConfigurationError('Plugin is not in a startable state', {
          context: { plugin: id, state: entry?.state ?? 'unknown' },
        }),
      );
    }

    const started = await this.#runHook(entry.definition, 'onStart', () =>
      entry.definition.onStart?.(entry.context),
    );
    if (!started.ok) return this.#fail(entry.definition, started.error);

    this.#plugins.set(id, { ...entry, state: 'started' });
    return ok(undefined);
  }

  /**
   * Stops a plugin.
   *
   * Tolerates any state. A crash during startup leaves a plugin partially
   * initialised, and shutdown must still be able to release whatever it did
   * acquire — which is also why `onStop` is required to be idempotent.
   */
  public async stop(id: PluginId): Promise<Result<void, CloudPilotError>> {
    const entry = this.#plugins.get(id);
    if (entry === undefined) return ok(undefined);
    if (entry.state === 'stopped') return ok(undefined);

    const stopped = await this.#runHook(entry.definition, 'onStop', () =>
      entry.definition.onStop?.(entry.context),
    );

    this.#plugins.set(id, { ...entry, state: 'stopped' });
    return stopped.ok ? ok(undefined) : err(stopped.error);
  }

  /**
   * Stops every plugin, in reverse start order.
   *
   * Reverse order because a later plugin may depend on an earlier one's
   * contributions via the event bus. Failures are collected rather than thrown:
   * one plugin refusing to stop must not strand the others.
   */
  public async stopAll(): Promise<readonly CloudPilotError[]> {
    const failures: CloudPilotError[] = [];
    for (const id of [...this.#plugins.keys()].reverse()) {
      const result = await this.stop(id);
      if (!result.ok) failures.push(result.error);
    }
    return failures;
  }

  /**
   * Health for one plugin. A plugin without a `health` hook reports healthy.
   *
   * A hook that throws yields `unhealthy` rather than propagating: a broken
   * health check must not break the health endpoint that reports it.
   */
  public async health(id: PluginId, checkedAt: string): Promise<PluginHealth> {
    const entry = this.#plugins.get(id);
    const timestamp = checkedAt as PluginHealth['checkedAt'];

    if (entry === undefined) {
      return {
        status: 'unhealthy',
        checkedAt: timestamp,
        checks: [],
        message: 'Plugin is not loaded',
      };
    }

    if (entry.state === 'failed') {
      return {
        status: 'unhealthy',
        checkedAt: timestamp,
        checks: [],
        message: entry.failure?.message ?? 'Plugin failed to initialise',
      };
    }

    if (entry.definition.health === undefined) return healthy(timestamp);

    try {
      return await entry.definition.health(entry.context);
    } catch (cause: unknown) {
      return {
        status: 'unhealthy',
        checkedAt: timestamp,
        checks: [],
        message: toCloudPilotError(cause).message,
      };
    }
  }

  /** Worst-of aggregation across every plugin. */
  public async aggregateHealth(checkedAt: string): Promise<HealthStatus> {
    const statuses = await Promise.all(
      [...this.#plugins.keys()].map(async (id) => (await this.health(id, checkedAt)).status),
    );
    return aggregateStatus(statuses);
  }

  /**
   * Runs a lifecycle hook, converting a thrown value into a `Result`.
   *
   * Plugins are third-party code from the host's perspective, so the host never
   * assumes a hook honours its contract.
   */
  async #runHook<T>(
    definition: PluginDefinition,
    hook: string,
    invoke: () => Promise<Result<T, CloudPilotError>> | undefined,
  ): Promise<Result<T | undefined, CloudPilotError>> {
    try {
      const outcome = await invoke();
      if (outcome === undefined) return ok(undefined);
      return outcome;
    } catch (cause: unknown) {
      const error = isCloudPilotError(cause)
        ? cause
        : toCloudPilotError(cause, { plugin: definition.id, hook });
      return err(error);
    }
  }

  #fail(definition: PluginDefinition, failure: CloudPilotError): Result<never, CloudPilotError> {
    const existing = this.#plugins.get(definition.id);
    this.#plugins.set(definition.id, {
      definition,
      context: existing?.context ?? this.#options.createContext(definition),
      state: 'failed',
      failure,
      ...(existing?.registration === undefined ? {} : { registration: existing.registration }),
    });
    return err(failure);
  }
}

function findTransportViolation(
  registration: PluginRegistration,
  declared: ReadonlySet<string>,
): { operation: string; transport: string } | undefined {
  for (const operation of registration.operations) {
    for (const transport of Object.keys(operation.exposure)) {
      if (!declared.has(transport)) {
        return { operation: operation.id, transport };
      }
    }
  }
  return undefined;
}
