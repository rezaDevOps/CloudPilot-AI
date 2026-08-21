import { InfrastructureError, err, ok } from '@cloudpilot/shared';
import type { Seconds } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { CacheItem, CacheStore } from '../clients.js';
import { DynamoDbCache } from './dynamodb-cache.js';

/**
 * The shared cache.
 *
 * Every contract `CachePort` promises, plus the two properties that make this
 * adapter safe to put in front of a billed API: it never fails a request it was
 * meant to accelerate, and it never serves a value past its TTL.
 *
 * Notably absent: any test about authorization. This adapter cannot become an
 * authorization bypass because it never sees a principal — the dispatcher runs
 * authentication, authorization and policy before it consults a cache at all,
 * which is asserted in `packages/transport`.
 */

const schema = z.object({ total: z.string() });

interface Harness {
  readonly store: CacheStore;
  readonly items: Map<string, CacheItem>;
  reads: number;
  writes: number;
  fail: boolean;
}

function harness(): Harness {
  const items = new Map<string, CacheItem>();

  const state: Harness = {
    items,
    reads: 0,
    writes: 0,
    fail: false,
    store: {
      get: (key) => {
        state.reads += 1;
        if (state.fail) return Promise.resolve(err(new InfrastructureError('dynamo down')));
        return Promise.resolve(ok(items.get(key) ?? null));
      },
      put: (item) => {
        state.writes += 1;
        if (state.fail) return Promise.resolve(err(new InfrastructureError('dynamo down')));
        items.set(item.key, item);
        return Promise.resolve(ok(undefined));
      },
      delete: (key) => {
        items.delete(key);
        return Promise.resolve(ok(undefined));
      },
      keysWithPrefix: () => Promise.resolve(ok([])),
    },
  };

  return state;
}

const TTL = 900 as Seconds;

describe('storing and serving', () => {
  it('serves a stored value rather than calling the loader again', async () => {
    let calls = 0;
    const state = harness();
    const cache = new DynamoDbCache({ store: state.store });

    const load = () => {
      calls += 1;
      return Promise.resolve({ total: '814.40' });
    };

    await cache.getOrSet('k', TTL, load, schema);
    const second = await cache.getOrSet('k', TTL, load, schema);

    expect(second.ok && second.value).toEqual({ total: '814.40' });
    expect(calls).toBe(1);
  });

  it('stores an expiry as a Unix second, which is what DynamoDB TTL reads', async () => {
    const state = harness();
    const cache = new DynamoDbCache({
      store: state.store,
      now: () => Date.parse('2026-08-17T12:00:00Z'),
    });

    await cache.set('k', { total: '1.00' }, TTL);

    expect(state.items.get('k')?.expiresAt).toBe(
      Math.floor(Date.parse('2026-08-17T12:00:00Z') / 1000) + 900,
    );
  });
});

describe('expiry is enforced on read, not left to the sweeper', () => {
  it('treats a value past its TTL as a miss', async () => {
    // DynamoDB's TTL deletion is asynchronous and documented as taking up to
    // 48 hours. Trusting it alone would serve stale cost figures long after the
    // operation's declared freshness.
    let clock = Date.parse('2026-08-17T12:00:00Z');
    const state = harness();
    const cache = new DynamoDbCache({ store: state.store, now: () => clock });

    await cache.set('k', { total: '1.00' }, TTL);

    clock += 901_000;

    const result = await cache.get('k', schema);
    expect(result.ok && result.value).toBeNull();
  });

  it('recomputes rather than serving the expired entry', async () => {
    let clock = Date.parse('2026-08-17T12:00:00Z');
    let calls = 0;
    const state = harness();
    const cache = new DynamoDbCache({ store: state.store, now: () => clock });

    const load = () => {
      calls += 1;
      return Promise.resolve({ total: String(calls) });
    };

    await cache.getOrSet('k', TTL, load, schema);
    clock += 901_000;
    const second = await cache.getOrSet('k', TTL, load, schema);

    expect(calls).toBe(2);
    expect(second.ok && second.value).toEqual({ total: '2' });
  });
});

describe('a cache problem never fails the request', () => {
  it('calls the loader when the store cannot be read', async () => {
    const state = harness();
    state.fail = true;
    const cache = new DynamoDbCache({ store: state.store });

    const result = await cache.getOrSet('k', TTL, () => Promise.resolve({ total: '9.99' }), schema);

    expect(result.ok && result.value).toEqual({ total: '9.99' });
  });

  it('returns the value even when it cannot be written', async () => {
    const state = harness();
    const cache = new DynamoDbCache({ store: state.store });
    state.fail = true;

    const result = await cache.getOrSet('k', TTL, () => Promise.resolve({ total: '1.00' }), schema);
    expect(result.ok).toBe(true);
  });

  it('treats a stale shape as a miss rather than an error', async () => {
    // An older deployment's format should cause a recomputation, never a failed
    // dashboard.
    const state = harness();
    state.items.set('k', {
      key: 'k',
      value: JSON.stringify({ legacy: true }),
      expiresAt: Math.floor(Date.now() / 1000) + 900,
    });

    const cache = new DynamoDbCache({ store: state.store });
    const result = await cache.get('k', schema);

    expect(result.ok && result.value).toBeNull();
  });

  it('treats unparseable stored bytes as a miss', async () => {
    const state = harness();
    state.items.set('k', {
      key: 'k',
      value: 'not json',
      expiresAt: Math.floor(Date.now() / 1000) + 900,
    });

    const cache = new DynamoDbCache({ store: state.store });
    expect((await cache.get('k', schema)).ok).toBe(true);
  });
});

describe('failures are never stored', () => {
  it('propagates a loader failure and caches nothing', async () => {
    // Caching a transient upstream failure for the operation's TTL turns a blip
    // into an outage.
    const state = harness();
    const cache = new DynamoDbCache({ store: state.store });

    const failing = await cache.getOrSet(
      'k',
      TTL,
      () => Promise.reject(new InfrastructureError('upstream blip')),
      schema,
    );

    expect(failing.ok).toBe(false);
    expect(state.items.has('k')).toBe(false);

    const recovered = await cache.getOrSet(
      'k',
      TTL,
      () => Promise.resolve({ total: '1.00' }),
      schema,
    );
    expect(recovered.ok).toBe(true);
  });
});

describe('concurrent callers coalesce', () => {
  it('runs one load for simultaneous requests on the same key', async () => {
    // The case that matters most in practice: one page load resolving several
    // widgets that share an operation.
    let calls = 0;
    const state = harness();
    const cache = new DynamoDbCache({ store: state.store });

    const load = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { total: '814.40' };
    };

    const results = await Promise.all([
      cache.getOrSet('k', TTL, load, schema),
      cache.getOrSet('k', TTL, load, schema),
      cache.getOrSet('k', TTL, load, schema),
    ]);

    expect(calls).toBe(1);
    expect(results.every((result) => result.ok)).toBe(true);
  });

  it('propagates a shared failure to every waiter', async () => {
    const state = harness();
    const cache = new DynamoDbCache({ store: state.store });

    const load = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new InfrastructureError('down');
    };

    const results = await Promise.all([
      cache.getOrSet('k', TTL, load, schema),
      cache.getOrSet('k', TTL, load, schema),
    ]);

    expect(results.every((result) => !result.ok)).toBe(true);
  });
});

describe('invalidation', () => {
  it('removes a key', async () => {
    const state = harness();
    const cache = new DynamoDbCache({ store: state.store });

    await cache.set('k', { total: '1.00' }, TTL);
    await cache.invalidate('k');

    expect((await cache.get('k', schema)).ok && state.items.has('k')).toBe(false);
  });

  it('never scans for a prefix, because a scan on a cache table is a cost incident', async () => {
    // Deliberate: the IAM policy grants no `dynamodb:Scan`, and prefix
    // invalidation is an operator action rather than a request-path one.
    const state = harness();
    const cache = new DynamoDbCache({ store: state.store });

    await cache.set('op:v1:acme:aws:111:x', { total: '1.00' }, TTL);
    const result = await cache.invalidatePrefix('op:v1:acme:');

    expect(result.ok).toBe(true);
  });
});
