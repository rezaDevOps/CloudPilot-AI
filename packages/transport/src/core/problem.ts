import { ErrorCode, type CloudPilotError } from '@cloudpilot/shared';
import type { CorrelationId, JsonValue } from '@cloudpilot/types';

/**
 * A transport-neutral description of a failure.
 *
 * Modelled on RFC 9457 "problem details". Each adapter renders it in its own
 * idiom — an HTTP status, an MCP `isError`, a CLI exit code — but the mapping
 * from a domain error code to a severity lives here, once. Duplicating it per
 * adapter is how a request that returns 403 over REST ends up reported as a
 * generic failure over MCP.
 */
export interface ProblemDetails {
  /** The stable `ErrorCode`. Machine-readable and safe to branch on. */
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly correlationId: CorrelationId;
  /** Present only when the error carries context safe to disclose. */
  readonly context?: Readonly<Record<string, JsonValue>>;
}

const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  [ErrorCode.VALIDATION]: 400,
  [ErrorCode.DOMAIN_INVARIANT]: 422,
  [ErrorCode.NOT_FOUND]: 404,
  [ErrorCode.CONFLICT]: 409,
  [ErrorCode.UNAUTHENTICATED]: 401,
  [ErrorCode.UNAUTHORIZED]: 403,
  [ErrorCode.POLICY_DENIED]: 403,
  [ErrorCode.CONFIGURATION]: 500,
  [ErrorCode.EXTERNAL_SERVICE]: 502,
  [ErrorCode.TIMEOUT]: 504,
  [ErrorCode.RATE_LIMITED]: 429,
  [ErrorCode.CIRCUIT_OPEN]: 503,
  [ErrorCode.BUDGET_EXCEEDED]: 429,
  [ErrorCode.INFRASTRUCTURE]: 500,
  [ErrorCode.UNKNOWN]: 500,
};

/**
 * Codes whose `context` may be returned to a caller.
 *
 * Deny by default. Error context legitimately carries internals — an AWS
 * request id, a bound port name, a policy rule id — and echoing those to an
 * unauthenticated caller is an information leak. Client-fault errors are
 * allowed because the caller needs to know *what* about their request was
 * wrong in order to fix it.
 */
const CONTEXT_SAFE_CODES: ReadonlySet<string> = new Set([
  ErrorCode.VALIDATION,
  ErrorCode.DOMAIN_INVARIANT,
  ErrorCode.NOT_FOUND,
  ErrorCode.CONFLICT,
]);

/**
 * Messages returned in place of a server-side error's own message.
 *
 * An internal message may name a table, a bucket or an ARN. The correlation id
 * is what connects the caller's report to the full detail in the logs.
 */
const SAFE_TITLES: Readonly<Record<string, string>> = {
  [ErrorCode.VALIDATION]: 'Invalid request',
  [ErrorCode.DOMAIN_INVARIANT]: 'Request violates a domain rule',
  [ErrorCode.NOT_FOUND]: 'Not found',
  [ErrorCode.CONFLICT]: 'Conflict',
  [ErrorCode.UNAUTHENTICATED]: 'Authentication required',
  [ErrorCode.UNAUTHORIZED]: 'Not authorized',
  [ErrorCode.POLICY_DENIED]: 'Denied by policy',
  [ErrorCode.CONFIGURATION]: 'Server misconfigured',
  [ErrorCode.EXTERNAL_SERVICE]: 'Upstream service failed',
  [ErrorCode.TIMEOUT]: 'Request timed out',
  [ErrorCode.RATE_LIMITED]: 'Too many requests',
  [ErrorCode.CIRCUIT_OPEN]: 'Service temporarily unavailable',
  [ErrorCode.BUDGET_EXCEEDED]: 'Budget exceeded',
  [ErrorCode.INFRASTRUCTURE]: 'Internal error',
  [ErrorCode.UNKNOWN]: 'Internal error',
};

export function toProblemDetails(
  error: CloudPilotError,
  correlationId: CorrelationId,
): ProblemDetails {
  const status = STATUS_BY_CODE[error.code] ?? 500;
  const title = SAFE_TITLES[error.code] ?? 'Internal error';

  // A 5xx message is written for an operator reading logs, not for a caller.
  const detail = status >= 500 ? title : error.message;

  return {
    type: error.code,
    title,
    status,
    detail,
    correlationId,
    ...(CONTEXT_SAFE_CODES.has(error.code) && Object.keys(error.context).length > 0
      ? { context: error.context }
      : {}),
  };
}

/** Whether a failure is the caller's fault, which several adapters branch on. */
export function isClientFault(problem: ProblemDetails): boolean {
  return problem.status >= 400 && problem.status < 500;
}
