import { DenyAllAuthorization, DenyAllPolicy } from '@cloudpilot/kernel';
import { InfrastructureError, UnauthenticatedError, err } from '@cloudpilot/shared';
import { OperationDispatcher } from '@cloudpilot/transport';
import { describe, expect, it } from 'vitest';

import { handleApiRequestWith, type ApiRequest } from '../../src/server/api.js';
import { harness } from '../support/harness.js';

/**
 * The HTTP surface, from an attacker's point of view.
 *
 * The adapter contains no authorization logic of its own — that is the design —
 * so every assertion here is really about whether the transport pipeline's
 * guarantees survive the trip through HTTP, and about what a response body
 * discloses when they do not.
 */

function request(overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'GET',
    path: '/reports/weekly',
    query: { days: '7', includeSummary: 'false' },
    body: undefined,
    headers: {},
    cookies: {},
    ...overrides,
  };
}

function parse(body: string): Record<string, unknown> {
  return JSON.parse(body) as Record<string, unknown>;
}

describe('authentication', () => {
  it('rejects an unauthenticated caller with a fixed body', async () => {
    const container = await harness();
    const authentication = container.authentication as unknown as {
      authenticate: () => Promise<unknown>;
    };
    authentication.authenticate = () =>
      Promise.resolve(err(new UnauthenticatedError('session 4f2 expired at 14:02 for user 42')));

    const response = await handleApiRequestWith(container, request());

    expect(response.status).toBe(401);
    // No hint about *why*: distinguishing an expired session from an unknown one
    // tells an attacker more than it tells a legitimate caller.
    expect(response.body).not.toMatch(/expired|user 42|4f2/);
    expect(parse(response.body)['title']).toBe('Authentication required');
  });

  it('never reaches an operation when authentication fails', async () => {
    let dispatched = false;
    const container = await harness();

    const authentication = container.authentication as unknown as {
      authenticate: () => Promise<unknown>;
    };
    authentication.authenticate = () => Promise.resolve(err(new UnauthenticatedError('no')));

    const dispatcher = container.dispatcher as unknown as { dispatch: () => Promise<unknown> };
    dispatcher.dispatch = () => {
      dispatched = true;
      return Promise.resolve(err(new InfrastructureError('should not happen')));
    };

    await handleApiRequestWith(container, request());
    expect(dispatched).toBe(false);
  });
});

describe('authorization', () => {
  it('refuses a caller the authorization port denies', async () => {
    // The adapter has no authorization code; this proves the pipeline's decision
    // reaches the wire intact.
    const container = await harness();

    // The real container with only the authorization ports swapped: everything
    // else — registry, logger, metrics, tracing, clock, ids — stays production
    // wiring, so this measures the pipeline rather than a hand-built stand-in.
    const denying = new OperationDispatcher({
      ...container.dispatcherDependencies,
      authz: new DenyAllAuthorization(),
      policy: new DenyAllPolicy(),
    });

    const response = await handleApiRequestWith(
      { ...container, dispatcher: denying },
      request({ headers: { 'x-correlation-id': 'corr-denied' } }),
    );

    expect(response.status).toBe(403);
    expect(parse(response.body)['title']).toBe('Not authorized');
  });

  it('does not disclose which capability was denied', async () => {
    const container = await harness();
    const dispatcher = container.dispatcher as unknown as { dispatch: () => Promise<unknown> };
    dispatcher.dispatch = () =>
      Promise.resolve(
        err(new InfrastructureError('denied for finops.insights.read on tenant acme')),
      );

    const response = await handleApiRequestWith(container, request());
    expect(response.body).not.toContain('finops.insights.read');
  });
});

describe('input validation happens once, in the pipeline', () => {
  it('rejects an out-of-range parameter with a safe problem document', async () => {
    const container = await harness();
    const response = await handleApiRequestWith(container, request({ query: { days: '500' } }));

    expect(response.status).toBe(400);

    const problem = parse(response.body);
    expect(problem['title']).toBe('Invalid request');
    // A client fault: the caller needs to know what about their request was
    // wrong, so context is disclosed here and only here.
    expect(JSON.stringify(problem['context'])).toMatch(/days/);
  });

  it('rejects a malformed body without a framework stack', async () => {
    const container = await harness();
    const response = await handleApiRequestWith(
      container,
      request({ method: 'POST', path: '/reports/weekly', body: 'not json' }),
    );

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.body).not.toMatch(/\bat .+\.(ts|js):\d+|SyntaxError/);
  });

  it('returns 404 for an operation that declared no REST exposure', async () => {
    // `finops.cost.get_and_usage` is MCP-only — the credential-holding boundary.
    // The web surface cannot reach it because the route table is built from
    // exposure metadata, not from a list someone maintains.
    const container = await harness();
    const response = await handleApiRequestWith(
      container,
      request({ path: '/cost/get_and_usage', query: { start: '2026-08-01', end: '2026-08-08' } }),
    );

    expect(response.status).toBe(404);
  });

  it('returns 405 with an Allow header for a wrong method', async () => {
    const container = await harness();
    const response = await handleApiRequestWith(container, request({ method: 'DELETE' }));

    expect(response.status).toBe(405);
    expect(response.headers['allow']).toContain('GET');
  });
});

describe('server faults disclose nothing', () => {
  it('reduces an infrastructure failure to a title and a correlation id', async () => {
    const container = await harness();
    const dispatcher = container.dispatcher as unknown as { dispatch: () => Promise<unknown> };
    dispatcher.dispatch = () =>
      Promise.resolve(
        err(
          new InfrastructureError(
            'GetCostAndUsage failed on arn:aws:ce::000000000000:/ce, table cp-prod-reports',
            { context: { table: 'cp-prod-reports', bucket: 'cp-internal' } },
          ),
        ),
      );

    const response = await handleApiRequestWith(
      container,
      request({ headers: { 'x-correlation-id': 'corr-5xx' } }),
    );

    // INFRASTRUCTURE maps to 500; EXTERNAL_SERVICE would be 502.
    expect(response.status).toBe(500);
    expect(response.body).not.toMatch(/arn:aws|cp-prod-reports|cp-internal|GetCostAndUsage/);
    expect(response.body).not.toMatch(/\bat .+\.(ts|js):\d+/);
    expect(parse(response.body)['correlationId']).toBe('corr-5xx');
  });
});

describe('correlation', () => {
  it('echoes an inbound correlation id on success', async () => {
    const container = await harness();
    const response = await handleApiRequestWith(
      container,
      request({ headers: { 'x-correlation-id': 'upstream-id' } }),
    );

    expect(response.status).toBe(200);
    expect(response.headers['x-correlation-id']).toBe('upstream-id');
  });

  it('mints one when the caller sent none', async () => {
    const container = await harness();
    const response = await handleApiRequestWith(container, request());

    expect(response.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('what a successful response may contain', () => {
  it('carries no permissions, roles or authorization state', async () => {
    const container = await harness();
    const response = await handleApiRequestWith(container, request());

    expect(response.body).not.toMatch(/"permissions"|grantedPermissions|"roles"/);
  });

  it('carries no credential, ARN or account identifier', async () => {
    const container = await harness();
    const response = await handleApiRequestWith(container, request());

    expect(response.body).not.toMatch(/AKIA[0-9A-Z]{16}|aws_secret|arn:aws:|000000000000/);
  });

  it('carries no tenant object, though the tenant scoped the call', async () => {
    const container = await harness();
    const response = await handleApiRequestWith(container, request());

    expect(response.status).toBe(200);
    expect(response.body).not.toMatch(/"tenantId"|"accounts"|defaultAccountId/);
  });

  it('returns exact decimal strings rather than JSON numbers for money', async () => {
    // A double would discard precision before a caller could reconstruct Money.
    const container = await harness();
    const response = await handleApiRequestWith(container, request());

    expect(parse(response.body)['total']).toBe('814.3991463873');
  });
});
