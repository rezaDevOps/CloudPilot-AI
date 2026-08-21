/**
 * `@cloudpilot/shared` — the DDD Shared Kernel.
 *
 * Cross-cutting primitives every bounded context relies on: the `Result` error
 * channel, the error taxonomy, exact monetary arithmetic, half-open date ranges
 * and resilience helpers.
 *
 * Deliberately excluded: anything with I/O, and any port interface. Ports live
 * in `@cloudpilot/kernel`. This package stays dependency-free apart from
 * `@cloudpilot/types`, so it can be imported from any layer without dragging in
 * infrastructure.
 */

export {
  all,
  andThen,
  err,
  fromPromise,
  fromThrowable,
  isErr,
  isOk,
  map,
  mapErr,
  ok,
  partition,
  unwrapOr,
  unwrapOrElse,
} from './result/result.js';

export {
  BudgetExceededError,
  CircuitOpenError,
  CloudPilotError,
  ConfigurationError,
  ConflictError,
  DomainError,
  ErrorCode,
  ExternalServiceError,
  InfrastructureError,
  NotFoundError,
  PolicyDeniedError,
  RateLimitedError,
  TimeoutError,
  UnauthenticatedError,
  UnauthorizedError,
  UnknownError,
  ValidationError,
  isCloudPilotError,
  isRetryable,
  toCloudPilotError,
} from './errors/errors.js';
export type { CloudPilotErrorOptions, ErrorContext } from './errors/errors.js';

export { Money } from './money/money.js';

export { DateRange, parseIso8601Date } from './time/date-range.js';

export {
  DEFAULT_RETRY_OPTIONS,
  computeBackoffDelay,
  retry,
  withTimeout,
} from './resilience/retry.js';
export type { RetryOptions } from './resilience/retry.js';

export { assertNever, invariant, isDefined, isNonEmptyArray } from './guards/guards.js';

export { SemVer } from './version/semver.js';
