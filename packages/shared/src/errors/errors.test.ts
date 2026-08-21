import { describe, expect, it } from 'vitest';

import {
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
} from './errors.js';

describe('taxonomy completeness', () => {
  // Every subclass is instantiated here so a mis-wired `code` — the value that
  // drives HTTP status mapping, metric dimensions and audit outcomes — cannot
  // ship unnoticed.
  const cases: readonly (readonly [CloudPilotError, string])[] = [
    [new ValidationError('m'), ErrorCode.VALIDATION],
    [new DomainError('m'), ErrorCode.DOMAIN_INVARIANT],
    [new NotFoundError('m'), ErrorCode.NOT_FOUND],
    [new ConflictError('m'), ErrorCode.CONFLICT],
    [new UnauthenticatedError('m'), ErrorCode.UNAUTHENTICATED],
    [new UnauthorizedError('m'), ErrorCode.UNAUTHORIZED],
    [new PolicyDeniedError('m'), ErrorCode.POLICY_DENIED],
    [new ConfigurationError('m'), ErrorCode.CONFIGURATION],
    [new ExternalServiceError('m'), ErrorCode.EXTERNAL_SERVICE],
    [new TimeoutError('m'), ErrorCode.TIMEOUT],
    [new RateLimitedError('m'), ErrorCode.RATE_LIMITED],
    [new CircuitOpenError('m'), ErrorCode.CIRCUIT_OPEN],
    [new BudgetExceededError('m'), ErrorCode.BUDGET_EXCEEDED],
    [new InfrastructureError('m'), ErrorCode.INFRASTRUCTURE],
    [new UnknownError('m'), ErrorCode.UNKNOWN],
  ];

  it.each(cases)('%s carries the expected code', (error, expectedCode) => {
    expect(error.code).toBe(expectedCode);
    expect(error).toBeInstanceOf(CloudPilotError);
  });

  it('assigns every ErrorCode to exactly one class', () => {
    const covered = new Set(cases.map(([error]) => error.code));
    expect(covered.size).toBe(Object.keys(ErrorCode).length);
  });

  it('keeps authorization and policy denial distinct', () => {
    // These map to different enforcement points — AuthorizationPort at the
    // transport boundary, PolicyPort inside the agent loop — so collapsing
    // them would erase a security-relevant distinction.
    expect(new UnauthorizedError('m').code).not.toBe(new PolicyDeniedError('m').code);
  });
});

describe('error taxonomy', () => {
  it('exposes a stable machine-readable code', () => {
    expect(new ValidationError('bad').code).toBe(ErrorCode.VALIDATION);
  });

  it('preserves instanceof across the hierarchy', () => {
    const error = new ValidationError('bad');
    expect(error).toBeInstanceOf(ValidationError);
    expect(error).toBeInstanceOf(CloudPilotError);
    expect(error).toBeInstanceOf(Error);
  });

  it('sets name from the concrete subclass', () => {
    expect(new TimeoutError('slow').name).toBe('TimeoutError');
  });

  it('retains the causing error', () => {
    const cause = new Error('underlying');
    expect(new ExternalServiceError('wrapped', { cause }).cause).toBe(cause);
  });

  it('carries JSON-safe diagnostic context', () => {
    const error = new ValidationError('bad', { context: { field: 'amount', attempt: 2 } });
    expect(error.context).toEqual({ field: 'amount', attempt: 2 });
  });
});

describe('retryability', () => {
  it.each([
    [new TimeoutError('t'), true],
    [new RateLimitedError('r'), true],
    [new ExternalServiceError('e'), true],
    [new ValidationError('v'), false],
    [new UnknownError('u'), false],
  ])('classifies %s correctly', (error, expected) => {
    expect(error.retryable).toBe(expected);
  });

  it('never retries an unknown failure, since safety cannot be established', () => {
    expect(isRetryable('a bare string')).toBe(false);
    expect(isRetryable(new Error('plain error'))).toBe(false);
    expect(isRetryable(null)).toBe(false);
  });

  it('honours a per-instance override', () => {
    expect(new ValidationError('normally final', { retryable: true }).retryable).toBe(true);
    expect(new TimeoutError('do not repeat', { retryable: false }).retryable).toBe(false);
  });
});

describe('toCloudPilotError', () => {
  it('returns an existing CloudPilotError unchanged', () => {
    const original = new ValidationError('already typed');
    expect(toCloudPilotError(original)).toBe(original);
  });

  it('wraps a native Error, keeping the message and cause', () => {
    const native = new Error('sdk failure');
    const wrapped = toCloudPilotError(native);

    expect(wrapped).toBeInstanceOf(UnknownError);
    expect(wrapped.message).toBe('sdk failure');
    expect(wrapped.cause).toBe(native);
  });

  it('wraps a thrown string', () => {
    expect(toCloudPilotError('just a string').message).toBe('just a string');
  });

  it.each([[null], [undefined], [42], [{ some: 'object' }]])(
    'wraps the non-Error value %s without throwing',
    (value) => {
      const wrapped = toCloudPilotError(value);
      expect(isCloudPilotError(wrapped)).toBe(true);
      expect(wrapped.message).toBe('Non-Error value was thrown');
    },
  );

  it('attaches supplied context', () => {
    expect(toCloudPilotError(new Error('x'), { operation: 'query' }).context).toEqual({
      operation: 'query',
    });
  });
});

describe('serialization', () => {
  it('produces a JSON-safe projection for logs and audit records', () => {
    const error = new ExternalServiceError('Cost Explorer unavailable', {
      context: { service: 'ce', region: 'eu-west-1' },
    });

    expect(error.toJSON()).toEqual({
      name: 'ExternalServiceError',
      code: ErrorCode.EXTERNAL_SERVICE,
      message: 'Cost Explorer unavailable',
      retryable: true,
      context: { service: 'ce', region: 'eu-west-1' },
    });
  });

  it('survives JSON.stringify without throwing', () => {
    const serialized = JSON.stringify(new TimeoutError('slow', { context: { ms: 5000 } }));
    expect(JSON.parse(serialized)).toMatchObject({ code: 'TIMEOUT', retryable: true });
  });
});
