import type { JsonValue } from '@cloudpilot/types';

/**
 * Machine-readable error codes.
 *
 * Codes are part of the platform's public contract: they appear in API
 * responses, audit records and metric dimensions, so they are stable and
 * renaming one is a breaking change.
 */
export const ErrorCode = {
  VALIDATION: 'VALIDATION',
  DOMAIN_INVARIANT: 'DOMAIN_INVARIANT',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  UNAUTHORIZED: 'UNAUTHORIZED',
  POLICY_DENIED: 'POLICY_DENIED',
  CONFIGURATION: 'CONFIGURATION',
  EXTERNAL_SERVICE: 'EXTERNAL_SERVICE',
  TIMEOUT: 'TIMEOUT',
  RATE_LIMITED: 'RATE_LIMITED',
  CIRCUIT_OPEN: 'CIRCUIT_OPEN',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  INFRASTRUCTURE: 'INFRASTRUCTURE',
  UNKNOWN: 'UNKNOWN',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Structured, JSON-safe diagnostic context attached to an error. */
export type ErrorContext = Readonly<Record<string, JsonValue>>;

export interface CloudPilotErrorOptions {
  readonly cause?: unknown;
  readonly context?: ErrorContext;
  /** Overrides the code's default retry semantics for this instance. */
  readonly retryable?: boolean;
}

/**
 * Base class for every error the platform raises deliberately.
 *
 * Three properties carry the weight:
 *
 * - `code` drives API status mapping, metric dimensions and audit outcomes,
 *   so callers branch on a stable enum rather than parsing messages.
 * - `retryable` is set by the error itself rather than inferred by the caller.
 *   Retry policy lives with the code that knows whether an operation is safe to
 *   repeat; `retry()` reads this and nothing else.
 * - `context` is JSON-safe by construction, so it can be logged, audited and
 *   returned across a transport without a serialization surprise.
 */
export abstract class CloudPilotError extends Error {
  public abstract readonly code: ErrorCode;
  public readonly context: ErrorContext;

  readonly #retryableOverride: boolean | undefined;

  // Public despite the class being abstract: subclasses inherit this
  // constructor rather than redeclaring it, so a `protected` modifier would
  // make `new ValidationError(...)` illegal at every call site. `abstract`
  // already prevents direct instantiation of the base.
  public constructor(message: string, options: CloudPilotErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.context = options.context ?? {};
    this.#retryableOverride = options.retryable;

    // Without this, `instanceof` fails for subclasses when the emitted target
    // is ES5-compatible. Cheap insurance against a confusing class of bug.
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /** Whether repeating the operation could plausibly succeed. */
  public get retryable(): boolean {
    return this.#retryableOverride ?? RETRYABLE_CODES.has(this.code);
  }

  /** JSON-safe projection for logs, audit records and transport responses. */
  public toJSON(): Readonly<Record<string, JsonValue>> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      context: this.context,
    };
  }
}

/**
 * Codes whose operations are safe to repeat.
 *
 * Deliberately conservative. Classifying a non-idempotent failure as retryable
 * turns one failed request into several, which is how a partial outage becomes
 * a full one.
 */
const RETRYABLE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  ErrorCode.TIMEOUT,
  ErrorCode.RATE_LIMITED,
  ErrorCode.EXTERNAL_SERVICE,
  ErrorCode.INFRASTRUCTURE,
]);

/** Input failed schema or format validation. */
export class ValidationError extends CloudPilotError {
  public override readonly code = ErrorCode.VALIDATION;
}

/** A domain rule was violated — the model refused to enter an invalid state. */
export class DomainError extends CloudPilotError {
  public override readonly code = ErrorCode.DOMAIN_INVARIANT;
}

export class NotFoundError extends CloudPilotError {
  public override readonly code = ErrorCode.NOT_FOUND;
}

export class ConflictError extends CloudPilotError {
  public override readonly code = ErrorCode.CONFLICT;
}

/** Caller identity could not be established. */
export class UnauthenticatedError extends CloudPilotError {
  public override readonly code = ErrorCode.UNAUTHENTICATED;
}

/** Identity established, but `AuthorizationPort` denied the action. */
export class UnauthorizedError extends CloudPilotError {
  public override readonly code = ErrorCode.UNAUTHORIZED;
}

/** `PolicyPort` denied an agent action. Distinct from authorization by design. */
export class PolicyDeniedError extends CloudPilotError {
  public override readonly code = ErrorCode.POLICY_DENIED;
}

/** Invalid or missing configuration. Raised at boot, never mid-request. */
export class ConfigurationError extends CloudPilotError {
  public override readonly code = ErrorCode.CONFIGURATION;
}

/** A downstream service failed. Retryable by default. */
export class ExternalServiceError extends CloudPilotError {
  public override readonly code = ErrorCode.EXTERNAL_SERVICE;
}

export class TimeoutError extends CloudPilotError {
  public override readonly code = ErrorCode.TIMEOUT;
}

export class RateLimitedError extends CloudPilotError {
  public override readonly code = ErrorCode.RATE_LIMITED;
}

/** A circuit breaker rejected the call without attempting it. */
export class CircuitOpenError extends CloudPilotError {
  public override readonly code = ErrorCode.CIRCUIT_OPEN;
}

/** A token, cost or request budget was exhausted. */
export class BudgetExceededError extends CloudPilotError {
  public override readonly code = ErrorCode.BUDGET_EXCEEDED;
}

export class InfrastructureError extends CloudPilotError {
  public override readonly code = ErrorCode.INFRASTRUCTURE;
}

/** Fallback for genuinely unclassifiable failures. Never retryable. */
export class UnknownError extends CloudPilotError {
  public override readonly code = ErrorCode.UNKNOWN;
}

export function isCloudPilotError(value: unknown): value is CloudPilotError {
  return value instanceof CloudPilotError;
}

/**
 * Determines retryability for any thrown value.
 *
 * Unknown values are treated as non-retryable: if we cannot establish that an
 * operation is safe to repeat, we do not repeat it.
 */
export function isRetryable(value: unknown): boolean {
  return isCloudPilotError(value) && value.retryable;
}

/**
 * Normalizes an unknown thrown value into a `CloudPilotError`.
 *
 * `catch` binds `unknown`, and JavaScript permits throwing anything. Adapters
 * use this at the boundary so domain code only ever sees the taxonomy.
 */
export function toCloudPilotError(value: unknown, context?: ErrorContext): CloudPilotError {
  if (isCloudPilotError(value)) return value;

  if (value instanceof Error) {
    return new UnknownError(value.message, {
      cause: value,
      ...(context === undefined ? {} : { context }),
    });
  }

  return new UnknownError(typeof value === 'string' ? value : 'Non-Error value was thrown', {
    cause: value,
    ...(context === undefined ? {} : { context }),
  });
}
