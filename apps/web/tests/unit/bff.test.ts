import { UnauthenticatedError, err } from '@cloudpilot/shared';
import { describe, expect, it } from 'vitest';

import { loadSlot, resolveSlotFor } from '../../src/server/dashboard.js';
import { establishContext } from '../../src/server/request-context.js';
import { getContainer, resetContainer } from '../../src/server/composition/runtime.js';
import { harness } from '../support/harness.js';

/**
 * The BFF's one job:
 *
 * ```
 * decode → authenticate → resolve tenant → invoke → encode
 * ```
 *
 * Nothing else belongs in it, and these tests are partly an assertion about that:
 * every one of them is about plumbing, because there is no business behaviour
 * here to test.
 */

describe('slot loading', () => {
  it('returns a resolved slot and the correlation id it used', async () => {
    const container = await harness();
    const result = await resolveSlotFor(container, { headers: {}, cookies: {} }, 'dashboard');

    expect('slot' in result).toBe(true);
    if (!('slot' in result)) return;

    expect(result.slot.widgets).toHaveLength(4);
    expect(result.correlationId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('reuses an inbound correlation id, so one request keeps one identity', async () => {
    // A request that crossed a proxy or a load balancer already has an id;
    // minting a second would break the join between the client's report and the
    // server's logs.
    const container = await harness();

    const result = await resolveSlotFor(
      container,
      { headers: { 'x-correlation-id': 'upstream-id' }, cookies: {} },
      'dashboard',
    );

    expect('slot' in result && result.correlationId).toBe('upstream-id');
  });

  it('stamps failed widgets with that same correlation id', async () => {
    const container = await harness();
    const dispatcher = container.dispatcher as unknown as { dispatch: () => Promise<unknown> };
    dispatcher.dispatch = () => Promise.resolve(err(new UnauthenticatedError('nope')));

    const result = await resolveSlotFor(
      container,
      { headers: { 'x-correlation-id': 'trace-me' }, cookies: {} },
      'dashboard',
    );

    if (!('slot' in result)) throw new Error('expected a slot');
    expect(result.slot.widgets.every((widget) => widget.correlationId === 'trace-me')).toBe(true);
  });

  it('reports an unauthenticated caller rather than throwing', async () => {
    // "Not signed in" is a normal outcome. A caller forced to inspect an error
    // to discover it will eventually render a stack to an anonymous visitor.
    const container = await harness();
    const authentication = container.authentication as unknown as {
      authenticate: () => Promise<unknown>;
    };
    authentication.authenticate = () =>
      Promise.resolve(err(new UnauthenticatedError('no session')));

    const result = await resolveSlotFor(container, { headers: {}, cookies: {} }, 'dashboard');

    expect(result).toMatchObject({ unauthenticated: true });
    expect(JSON.stringify(result)).not.toContain('no session');
  });

  it('resolves a different slot without any slot-specific code', async () => {
    // The reports slot exists because a plugin declared a widget for it, not
    // because the BFF knows about reports.
    const container = await harness();
    const result = await resolveSlotFor(container, { headers: {}, cookies: {} }, 'reports');

    if (!('slot' in result)) throw new Error('expected a slot');
    expect(result.slot.widgets.map((widget) => widget.descriptor.id)).toEqual([
      'finops.weekly-report',
    ]);
  });
});

describe('the entry point the server function calls', () => {
  it('resolves a dashboard against the process-wide container', async () => {
    // `loadSlot` is the thin wrapper the route's server function invokes; the
    // work is in `resolveSlotFor`, and this proves the two are joined up.
    resetContainer();

    const result = await loadSlot({ headers: {}, cookies: {} }, 'dashboard');

    expect('slot' in result).toBe(true);
    expect('slot' in result && result.slot.widgets.length).toBeGreaterThan(0);
  });
});

describe('authentication failures are normalised', () => {
  it('does not distinguish no session from an expired one', async () => {
    const container = await harness();
    const authentication = container.authentication as unknown as {
      authenticate: () => Promise<unknown>;
    };
    authentication.authenticate = () =>
      Promise.resolve(err(new UnauthenticatedError('token expired at 14:02 for user 42')));

    const context = await establishContext(
      container,
      { headers: {}, cookies: {} },
      'corr' as never,
    );

    expect(context.ok).toBe(false);
    // The detail stays server-side; all three cases are "sign in".
    expect(!context.ok && context.error.message).toBe('Authentication required');
  });
});

describe('the process-wide container', () => {
  it('is built once and reused', async () => {
    // Rebuilding per request would re-register the plugin and discard the cache,
    // which is the one thing standing between a refresh loop and a bill.
    resetContainer();

    const [first, second] = await Promise.all([getContainer(), getContainer()]);
    expect(first).toBe(second);
  });

  it('can be rebuilt, so a test may change configuration', async () => {
    resetContainer();
    const before = await getContainer();

    resetContainer();
    const after = await getContainer();

    expect(after).not.toBe(before);
  });

  it('starts offline, needing no AWS credentials', async () => {
    resetContainer();
    const container = await getContainer();

    // The default posture: sample data, scripted model, local authentication.
    expect(container.config.security.allowInsecureLocalAuth).toBe(true);
    expect(container.registry.size).toBe(2);
  });
});
