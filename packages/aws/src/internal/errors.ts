import {
  ConfigurationError,
  ExternalServiceError,
  RateLimitedError,
  TimeoutError,
  UnauthorizedError,
  ValidationError,
  type CloudPilotError,
  type ErrorContext,
} from '@cloudpilot/shared';

/**
 * The anti-corruption boundary for failures.
 *
 * **No AWS SDK exception instance ever escapes this module.** SDK errors are
 * inspected here and discarded; what propagates is a `CloudPilotError` whose
 * `cause` is a plain `Error` reconstructed from the original name, message and
 * stack.
 *
 * Keeping the SDK instance as `cause` would be easier and would preserve more
 * detail, but it would also leak `@aws-sdk` classes across the package
 * boundary: any caller could `instanceof ThrottlingException` and quietly grow
 * a dependency on the vendor's taxonomy. Reconstructing costs one allocation
 * and keeps the boundary real rather than nominal.
 */

/** The subset of an SDK error's shape this layer reads. Never re-exported. */
interface SdkErrorShape {
  readonly name?: unknown;
  readonly message?: unknown;
  readonly stack?: unknown;
  readonly $metadata?: { readonly httpStatusCode?: unknown; readonly requestId?: unknown };
  readonly $fault?: unknown;
  readonly code?: unknown;
}

/**
 * Throttling and quota exhaustion. Retryable, and the reason the client-side
 * rate limiter exists — arriving here means the limiter was too generous.
 */
const THROTTLING_NAMES: ReadonlySet<string> = new Set([
  'ThrottlingException',
  'Throttling',
  'ThrottledException',
  'TooManyRequestsException',
  'RequestLimitExceeded',
  'RequestThrottled',
  'RequestThrottledException',
  'ProvisionedThroughputExceededException',
  'TransactionInProgressException',
  'SlowDown',
  'EC2ThrottledException',
  'LimitExceededException',
]);

/** Transient service-side faults. Retryable. */
const TRANSIENT_NAMES: ReadonlySet<string> = new Set([
  'InternalServerError',
  'InternalError',
  'InternalFailure',
  'ServiceUnavailable',
  'ServiceUnavailableException',
  'ServiceException',
  'InternalServerException',
  'ModelNotReadyException',
  'ModelTimeoutException',
]);

/** Network and timeout conditions, which the SDK surfaces by several names. */
const TIMEOUT_NAMES: ReadonlySet<string> = new Set([
  'TimeoutError',
  'RequestTimeout',
  'RequestTimeoutException',
  'ConnectTimeoutError',
  'AbortError',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ENOTFOUND',
  'NetworkingError',
]);

/** Authentication and authorization. Never retryable — retrying cannot help. */
const ACCESS_NAMES: ReadonlySet<string> = new Set([
  'AccessDenied',
  'AccessDeniedException',
  'UnauthorizedException',
  'UnauthorizedOperation',
  'UnrecognizedClientException',
  'AuthFailure',
  'MissingAuthenticationToken',
  'SignatureDoesNotMatch',
]);

/** Credentials that exist but cannot be used. A configuration problem, not a bug. */
const CREDENTIAL_NAMES: ReadonlySet<string> = new Set([
  'CredentialsProviderError',
  'CredentialsError',
  'ExpiredToken',
  'ExpiredTokenException',
  'InvalidClientTokenId',
  'TokenRefreshRequired',
  'InvalidIdentityTokenException',
  'ProviderError',
]);

/** Malformed or impossible requests. Not retryable — the request itself is wrong. */
const VALIDATION_NAMES: ReadonlySet<string> = new Set([
  'ValidationException',
  'ValidationError',
  'InvalidParameterValue',
  'InvalidParameterCombination',
  'MissingParameter',
  'InvalidNextTokenException',
  'InvalidRequestException',
  'MalformedQueryString',
  'BillExpirationException',
  'DataUnavailableException',
  'UnsupportedOperation',
  'ResourceNotFoundException',
  'ServiceQuotaExceededException',
]);

export interface AwsErrorDetails {
  readonly operation: string;
  readonly service: string;
  readonly region: string;
}

/**
 * Maps any thrown value from an SDK call into the platform error taxonomy.
 *
 * Classification is by error *name* rather than by `instanceof`, because the
 * SDK's exception classes are exactly what must not be referenced here — and
 * because names are stable across SDK majors while class identity is not.
 */
export function mapAwsError(cause: unknown, details: AwsErrorDetails): CloudPilotError {
  const shape = toShape(cause);
  const name = readString(shape.name) ?? readString(shape.code) ?? 'UnknownError';
  const message = readString(shape.message) ?? 'AWS request failed';
  const status = readNumber(shape.$metadata?.httpStatusCode);
  const requestId = readString(shape.$metadata?.requestId);

  const context: ErrorContext = {
    operation: details.operation,
    service: details.service,
    region: details.region,
    awsErrorName: name,
    ...(status === undefined ? {} : { httpStatusCode: status }),
    // The request id is what AWS Support asks for first; losing it makes an
    // outage far harder to diagnose.
    ...(requestId === undefined ? {} : { awsRequestId: requestId }),
  };

  const sanitized = sanitize(cause, name, message);
  const options = { cause: sanitized, context };

  if (THROTTLING_NAMES.has(name) || status === 429) {
    return new RateLimitedError(`AWS throttled ${details.operation}`, options);
  }

  if (TIMEOUT_NAMES.has(name)) {
    return new TimeoutError(`AWS request timed out: ${details.operation}`, options);
  }

  if (ACCESS_NAMES.has(name) || status === 403) {
    return new UnauthorizedError(`AWS denied ${details.operation}`, options);
  }

  if (CREDENTIAL_NAMES.has(name)) {
    return new ConfigurationError(`AWS credentials unusable for ${details.operation}`, options);
  }

  if (VALIDATION_NAMES.has(name) || (status !== undefined && status >= 400 && status < 500)) {
    return new ValidationError(`AWS rejected ${details.operation}: ${message}`, options);
  }

  if (TRANSIENT_NAMES.has(name) || (status !== undefined && status >= 500)) {
    return new ExternalServiceError(`AWS service error during ${details.operation}`, options);
  }

  // Unrecognised, and `$fault: 'server'` is the SDK's own signal that retrying
  // is reasonable. Anything else is treated as non-retryable: repeating an
  // unclassified failure risks amplifying an outage.
  const retryable = shape.$fault === 'server';
  return new ExternalServiceError(`AWS request failed: ${details.operation}`, {
    ...options,
    retryable,
  });
}

/**
 * Rebuilds a plain `Error` carrying the original diagnostics.
 *
 * This is the step that actually stops SDK classes at the boundary while
 * keeping a stack trace for debugging.
 */
function sanitize(cause: unknown, name: string, message: string): Error {
  const rebuilt = new Error(`${name}: ${message}`);
  const stack = readString(toShape(cause).stack);
  if (stack !== undefined) rebuilt.stack = stack;
  return rebuilt;
}

function toShape(value: unknown): SdkErrorShape {
  return typeof value === 'object' && value !== null ? value : {};
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
