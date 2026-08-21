import type { Brand } from './brand.js';

/**
 * Validated primitives shared across every bounded context.
 *
 * Each is branded, so a value of one of these types is proof that validation
 * has already run. Smart constructors live in `@cloudpilot/shared`.
 */

/** Calendar date, `YYYY-MM-DD`. AWS Cost Explorer speaks in these, not instants. */
export type Iso8601Date = Brand<string, 'Iso8601Date'>;

/** Instant in UTC, `YYYY-MM-DDTHH:mm:ss.sssZ`. */
export type Iso8601DateTime = Brand<string, 'Iso8601DateTime'>;

/** AWS region identifier, e.g. `eu-west-1`. */
export type AwsRegion = Brand<string, 'AwsRegion'>;

/** 12-digit AWS account identifier. Branded because it is frequently redacted. */
export type AwsAccountId = Brand<string, 'AwsAccountId'>;

/** ISO 4217 currency code, e.g. `USD`. */
export type CurrencyCode = Brand<string, 'CurrencyCode'>;

/** Correlates every log line, span, audit record and tool call in one request. */
export type CorrelationId = Brand<string, 'CorrelationId'>;

/**
 * Isolation boundary for ports. Every `StoragePort`, `CachePort` and
 * `VectorStorePort` call is namespaced, so one plugin cannot read another's
 * state at runtime — the runtime counterpart to the compile-time rule that
 * plugins may not import each other.
 */
export type Namespace = Brand<string, 'Namespace'>;

/** Stable, globally unique plugin identifier, e.g. `finops`. */
export type PluginId = Brand<string, 'PluginId'>;

/** Namespaced operation identifier, e.g. `finops.reports.weekly.get`. */
export type OperationId = Brand<string, 'OperationId'>;

/**
 * A logical model name such as `reasoning`, `fast` or `finops.summarizer`.
 *
 * Plugins never name a vendor model. Configuration resolves an alias to a
 * concrete provider and model id, which is what makes swapping providers — or
 * A/B testing two models — a deployment change rather than a code change.
 */
export type ModelAlias = Brand<string, 'ModelAlias'>;

/** Whole seconds. Distinguishes TTLs and timeouts from millisecond durations. */
export type Seconds = Brand<number, 'Seconds'>;

/** Whole milliseconds. */
export type Milliseconds = Brand<number, 'Milliseconds'>;
