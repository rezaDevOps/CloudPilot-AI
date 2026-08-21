import { isCloudPilotError, isRetryable } from '@cloudpilot/shared';
import { describe, expect, it } from 'vitest';

import { mapAwsError, type AwsErrorDetails } from './errors.js';

const details: AwsErrorDetails = {
  operation: 'GetCostAndUsage',
  service: 'ce',
  region: 'eu-west-1',
};

/**
 * Builds a value shaped like an SDK error.
 *
 * A real service exception extends `Error` and carries `$metadata` and
 * `$fault` as own properties, so the fixture does the same — a plain object
 * would be testing against a shape the SDK never produces.
 */
function sdkError(
  name: string,
  extra: { httpStatusCode?: number; requestId?: string; fault?: string } = {},
): Error {
  const error = new Error(`${name} occurred`);
  error.name = name;
  error.stack = `${name}: boom\n    at somewhere`;

  return Object.assign(error, {
    $fault: extra.fault,
    $metadata: {
      ...(extra.httpStatusCode === undefined ? {} : { httpStatusCode: extra.httpStatusCode }),
      ...(extra.requestId === undefined ? {} : { requestId: extra.requestId }),
    },
  });
}

describe('classification', () => {
  it.each([
    ['ThrottlingException', 'RATE_LIMITED', true],
    ['TooManyRequestsException', 'RATE_LIMITED', true],
    ['RequestLimitExceeded', 'RATE_LIMITED', true],
    ['InternalServerError', 'EXTERNAL_SERVICE', true],
    ['ServiceUnavailable', 'EXTERNAL_SERVICE', true],
    ['TimeoutError', 'TIMEOUT', true],
    ['ECONNRESET', 'TIMEOUT', true],
    ['AccessDeniedException', 'UNAUTHORIZED', false],
    ['UnrecognizedClientException', 'UNAUTHORIZED', false],
    ['ExpiredTokenException', 'CONFIGURATION', false],
    ['CredentialsProviderError', 'CONFIGURATION', false],
    ['ValidationException', 'VALIDATION', false],
    ['DataUnavailableException', 'VALIDATION', false],
    ['InvalidNextTokenException', 'VALIDATION', false],
  ])('maps %s to %s (retryable=%s)', (name, code, retryable) => {
    const error = mapAwsError(sdkError(name), details);

    expect(error.code).toBe(code);
    expect(error.retryable).toBe(retryable);
  });

  it('classifies by HTTP status when the name is unfamiliar', () => {
    expect(mapAwsError(sdkError('SomethingNew', { httpStatusCode: 429 }), details).code).toBe(
      'RATE_LIMITED',
    );
    expect(mapAwsError(sdkError('SomethingNew', { httpStatusCode: 403 }), details).code).toBe(
      'UNAUTHORIZED',
    );
    expect(mapAwsError(sdkError('SomethingNew', { httpStatusCode: 503 }), details).code).toBe(
      'EXTERNAL_SERVICE',
    );
    expect(mapAwsError(sdkError('SomethingNew', { httpStatusCode: 400 }), details).code).toBe(
      'VALIDATION',
    );
  });

  it('treats an unclassifiable failure as NOT retryable', () => {
    // Repeating an unclassified failure risks amplifying an outage, so the
    // conservative default is to stop.
    const error = mapAwsError(sdkError('CompletelyUnknown'), details);

    expect(error.code).toBe('EXTERNAL_SERVICE');
    expect(error.retryable).toBe(false);
  });

  it('honours the SDK server-fault hint for unknown names', () => {
    const error = mapAwsError(sdkError('CompletelyUnknown', { fault: 'server' }), details);
    expect(error.retryable).toBe(true);
  });

  it('reads a legacy `code` property when `name` is absent', () => {
    const error = mapAwsError(
      Object.assign(new Error('slow down'), { name: '', code: 'ThrottlingException' }),
      details,
    );
    expect(error.code).toBe('RATE_LIMITED');
  });
});

describe('anti-corruption', () => {
  it('never returns the original SDK error object as the cause', () => {
    // The core ACL guarantee: no caller can reach the vendor exception, so
    // nobody can grow an `instanceof ThrottlingException` dependency.
    const original = sdkError('ThrottlingException');
    const mapped = mapAwsError(original, details);

    expect(mapped.cause).not.toBe(original);
    expect(mapped.cause).toBeInstanceOf(Error);
  });

  it('preserves the original name, message and stack for debugging', () => {
    const mapped = mapAwsError(sdkError('ThrottlingException'), details);
    const cause = mapped.cause as Error;

    expect(cause.message).toContain('ThrottlingException');
    expect(cause.message).toContain('occurred');
    expect(cause.stack).toContain('at somewhere');
  });

  it('carries no $metadata or $fault on the rebuilt cause', () => {
    const mapped = mapAwsError(sdkError('ThrottlingException', { fault: 'client' }), details);

    expect(mapped.cause).not.toHaveProperty('$metadata');
    expect(mapped.cause).not.toHaveProperty('$fault');
  });

  it('always produces a platform error, whatever was thrown', () => {
    for (const thrown of [null, undefined, 'a string', 42, {}, new Error('plain')]) {
      expect(isCloudPilotError(mapAwsError(thrown, details))).toBe(true);
    }
  });
});

describe('diagnostics', () => {
  it('records the operation, service and region', () => {
    const error = mapAwsError(sdkError('ThrottlingException'), details);

    expect(error.context).toMatchObject({
      operation: 'GetCostAndUsage',
      service: 'ce',
      region: 'eu-west-1',
      awsErrorName: 'ThrottlingException',
    });
  });

  it('preserves the AWS request id, which support asks for first', () => {
    const error = mapAwsError(
      sdkError('InternalServerError', { requestId: 'abc-123', httpStatusCode: 500 }),
      details,
    );

    expect(error.context).toMatchObject({ awsRequestId: 'abc-123', httpStatusCode: 500 });
  });

  it('omits absent metadata rather than emitting undefined', () => {
    const error = mapAwsError(
      Object.assign(new Error('x'), { name: 'ThrottlingException' }),
      details,
    );

    expect(error.context).not.toHaveProperty('awsRequestId');
    expect(error.context).not.toHaveProperty('httpStatusCode');
  });

  it('produces a JSON-safe projection', () => {
    const error = mapAwsError(sdkError('ThrottlingException', { requestId: 'r-1' }), details);

    expect(() => JSON.stringify(error)).not.toThrow();
    expect(JSON.parse(JSON.stringify(error))).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('agrees with the shared retry predicate', () => {
    expect(isRetryable(mapAwsError(sdkError('ThrottlingException'), details))).toBe(true);
    expect(isRetryable(mapAwsError(sdkError('ValidationException'), details))).toBe(false);
  });
});
