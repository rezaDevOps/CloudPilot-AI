import type { Iso8601DateTime, JsonValue } from '@cloudpilot/types';

/**
 * Three states, not two.
 *
 * `degraded` is the one that earns its place: a plugin whose cache is cold, or
 * whose optional port is unbound, still serves correct results and must not be
 * pulled from rotation — but the condition has to be visible. A boolean forces
 * a choice between a false alarm and silence.
 */
export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy';

export interface HealthCheck {
  readonly name: string;
  readonly status: HealthStatus;
  /** Measured value behind the verdict: queue depth, cache hit rate, age. */
  readonly observedValue?: JsonValue;
  readonly message?: string;
  readonly durationMs?: number;
}

export interface PluginHealth {
  readonly status: HealthStatus;
  readonly checkedAt: Iso8601DateTime;
  readonly checks: readonly HealthCheck[];
  readonly message?: string;
}

const SEVERITY: Readonly<Record<HealthStatus, number>> = {
  healthy: 0,
  degraded: 1,
  unhealthy: 2,
};

/**
 * Combines statuses worst-of.
 *
 * Optimistic aggregation would let one broken dependency hide behind healthy
 * ones, which is the failure mode health checks exist to prevent. An empty set
 * is healthy: nothing to report is not the same as something being wrong.
 */
export function aggregateStatus(statuses: readonly HealthStatus[]): HealthStatus {
  return statuses.reduce<HealthStatus>(
    (worst, status) => (SEVERITY[status] > SEVERITY[worst] ? status : worst),
    'healthy',
  );
}

/** Builds a `PluginHealth` whose overall status is derived from its checks. */
export function healthFromChecks(
  checks: readonly HealthCheck[],
  checkedAt: Iso8601DateTime,
  message?: string,
): PluginHealth {
  return {
    status: aggregateStatus(checks.map((check) => check.status)),
    checkedAt,
    checks,
    ...(message === undefined ? {} : { message }),
  };
}

/** The default for a plugin that declares no `health` hook. */
export function healthy(checkedAt: Iso8601DateTime): PluginHealth {
  return { status: 'healthy', checkedAt, checks: [] };
}
