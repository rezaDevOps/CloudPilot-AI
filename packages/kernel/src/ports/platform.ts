import type { CorrelationId, Iso8601Date, Iso8601DateTime, JsonValue } from '@cloudpilot/types';

import { createPortToken, type PortToken } from './token.js';

/**
 * The only sanctioned source of "now".
 *
 * `Date.now()` inside business logic makes behaviour untestable: "the previous
 * seven days" cannot be asserted when the answer changes daily. Every time-
 * dependent decision takes the clock as a dependency, so a `FixedClock` makes
 * report generation fully deterministic.
 */
export interface ClockPort {
  now(): Iso8601DateTime;
  /** Today's calendar date in UTC — the granularity cost APIs work in. */
  today(): Iso8601Date;
  /** Epoch milliseconds, for measuring durations. */
  epochMillis(): number;
}

/**
 * Evaluation context for a flag. Enables percentage rollouts and per-tenant
 * targeting without changing a call site when that capability arrives.
 */
export interface FlagContext {
  readonly principalId?: string;
  readonly tenantId?: string;
  readonly attributes?: Readonly<Record<string, string>>;
}

/**
 * Feature flags.
 *
 * Synchronous by design. An async flag check invites a network call on a hot
 * path; real implementations (AppConfig, LaunchDarkly) poll in the background
 * and answer from a local snapshot, so the port reflects that shape.
 */
export interface FeatureFlagPort {
  isEnabled(flag: string, context?: FlagContext): boolean;
  /** Multivariate value, or `fallback` when the flag is unknown. */
  variant<T extends JsonValue>(flag: string, fallback: T, context?: FlagContext): T;
}

/**
 * Identifier generation.
 *
 * A port rather than a direct `crypto.randomUUID()` call so tests can produce
 * stable ids and make snapshots meaningful.
 */
export interface IdGeneratorPort {
  /**
   * A UUID v7.
   *
   * v7 rather than v4 because it is time-ordered: identifiers sort
   * chronologically, which keeps database index locality good and makes
   * paginating by id equivalent to paginating by creation time.
   */
  uuid(): string;
  correlationId(): CorrelationId;
}

export const CLOCK_PORT: PortToken<ClockPort> = createPortToken(
  'platform.clock',
  'The single source of current time',
);

export const FEATURE_FLAG_PORT: PortToken<FeatureFlagPort> = createPortToken(
  'platform.featureFlags',
  'Feature flag evaluation',
);

export const ID_GENERATOR_PORT: PortToken<IdGeneratorPort> = createPortToken(
  'platform.ids',
  'Identifier generation',
);
