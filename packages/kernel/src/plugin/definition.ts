import type { CloudPilotError, SemVer } from '@cloudpilot/shared';
import type { Result } from '@cloudpilot/types';

import type { EventSubscription } from '../ports/messaging.js';
import type { ScheduleDefinition } from '../ports/scheduling.js';
import type { Agent } from './agent.js';
import type { PluginContext } from './context.js';
import type { PluginHealth } from './health.js';
import type { PluginManifest } from './manifest.js';
import type { OperationDefinition } from './operation.js';
import type { WidgetDescriptor } from './widget.js';
import type { WidgetProjection } from './widget-projection.js';

/** Everything a plugin contributes back to the host. */
export interface PluginRegistration {
  readonly agents: readonly Agent[];
  readonly operations: readonly OperationDefinition[];
  readonly subscriptions: readonly EventSubscription[];
  readonly schedules: readonly ScheduleDefinition[];
  /**
   * Widgets this plugin contributes, as pure metadata.
   *
   * No component, no markup, no framework reference — `packages/ui` owns every
   * rendering decision and binds a component per category.
   */
  readonly ui: readonly WidgetDescriptor[];
  /**
   * How each widget's operation output becomes display-ready content.
   *
   * Optional, because a plugin may contribute operations and no widgets. When a
   * widget is contributed without one, resolution fails loudly rather than
   * rendering an empty card — a missing projection is a wiring mistake, and a
   * wiring mistake that looks like missing data is the expensive kind.
   */
  readonly projections?: readonly WidgetProjection[];
}

export type LifecycleResult = Promise<Result<void, CloudPilotError>>;

/**
 * A business capability.
 *
 * Every hook returns `Result` rather than throwing, so one plugin failing to
 * start is a value the host handles — it isolates and reports the failure
 * instead of taking the whole process down with it.
 *
 * Lifecycle order:
 *
 * ```
 *   resolve ports → onUpgrade? → onLoad? → register → onStart? → [serving] → onStop?
 * ```
 */
export interface PluginDefinition extends PluginManifest {
  /**
   * Migrates persisted data when the stored version differs from this one.
   *
   * Runs before `onLoad` so nothing can read a stale schema first.
   */
  onUpgrade?(context: PluginContext, from: SemVer): LifecycleResult;

  /**
   * Ports are resolved and configuration is validated. No traffic yet.
   *
   * Somewhere to fail fast on a bad configuration, while the failure is still
   * cheap and attributable to this plugin.
   */
  onLoad?(context: PluginContext): LifecycleResult;

  /**
   * Returns this plugin's contributions. The only required hook.
   *
   * **Must be pure** — no I/O, no side effects. Purity is what lets the host
   * enumerate a plugin's operations without starting it, which CLI `--help`,
   * OpenAPI generation and CI manifest validation all depend on.
   */
  register(context: PluginContext): Promise<Result<PluginRegistration, CloudPilotError>>;

  /**
   * The host has wired every contribution. Open connections, subscribe, start timers.
   */
  onStart?(context: PluginContext): LifecycleResult;

  /**
   * Graceful shutdown: drain, flush, close.
   *
   * **Must be idempotent.** A crash partway through startup calls this on a
   * partially started plugin, and the shutdown path may then call it again.
   */
  onStop?(context: PluginContext): LifecycleResult;

  /** Liveness and readiness. A plugin that omits this is reported healthy. */
  health?(context: PluginContext): Promise<PluginHealth>;
}

/** Where a plugin is in its lifecycle. Tracked by the host, exposed for diagnostics. */
export type PluginState = 'discovered' | 'loaded' | 'registered' | 'started' | 'stopped' | 'failed';
