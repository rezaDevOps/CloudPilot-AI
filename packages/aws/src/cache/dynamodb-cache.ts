import type { CachePort, PortResult } from '@cloudpilot/kernel';
import { ok, err, toCloudPilotError, type CloudPilotError } from '@cloudpilot/shared';
import type { Result, Seconds } from '@cloudpilot/types';
import type { ZodType } from 'zod';

import type { CacheItem, CacheStore } from '../clients.js';

/**
 * A shared cache backed by DynamoDB.
 *
 * The in-memory adapter is correct for one process. On Lambda there are many
 * execution environments, each with its own memory, so an in-process cache
 * multiplies Cost Explorer requests by the number of warm environments — at
 * $0.01 each, that is a billing consequence rather than a performance one.
 *
 * **Every semantic the platform locked in is preserved, and none of them lives
 * here.** Authorization runs before the dispatcher consults a cache at all;
 * commands and failures are never offered to one; the key is built by the
 * dispatcher from tenant, provider, account, operation and a deterministic
 * parameter hash. This adapter stores bytes under a key it is given and expires
 * them. It cannot become an authorization bypass because it never sees a
 * principal.
 *
 * Failure is never fatal. `CachePort` promises that a cache problem degrades to
 * calling the loader, and every method here honours that: a DynamoDB error
 * during `getOrSet` runs `load` and returns its value rather than failing the
 * request that a cache was supposed to accelerate.
 */
export interface DynamoDbCacheOptions {
  readonly store: CacheStore;
  /**
   * Wall clock, injectable for tests.
   *
   * Expiry is enforced on read as well as by DynamoDB's TTL sweeper, which is
   * asynchronous and documented as taking up to 48 hours. Trusting the sweeper
   * alone would serve stale cost data long after its TTL.
   */
  readonly now?: () => number;
}

export class DynamoDbCache implements CachePort {
  readonly #store: CacheStore;
  readonly #now: () => number;
  /**
   * In-flight loads, per key, within this execution environment.
   *
   * DynamoDB cannot coalesce concurrent callers across processes, so this
   * removes the stampede that matters most in practice: one page load resolving
   * several widgets that share an operation.
   */
  readonly #inFlight = new Map<string, Promise<unknown>>();

  public constructor(options: DynamoDbCacheOptions) {
    this.#store = options.store;
    this.#now = options.now ?? Date.now;
  }

  public async get<T>(key: string, schema: ZodType<T>): PortResult<T | null> {
    const item = await this.#read(key);
    if (!item.ok) return ok(null);

    return ok(this.#decode(item.value, schema));
  }

  public async set(key: string, value: unknown, ttl: Seconds): PortResult<void> {
    const expiresAt = Math.floor(this.#now() / 1000) + ttl;

    const written = await this.#store.put({
      key,
      value: JSON.stringify(value),
      expiresAt,
    });

    // A failed write is a missed optimisation, not a failed request.
    return written.ok ? ok(undefined) : ok(undefined);
  }

  public async getOrSet<T>(
    key: string,
    ttl: Seconds,
    load: () => Promise<T>,
    schema: ZodType<T>,
  ): PortResult<T> {
    const cached = await this.#read(key);
    if (cached.ok) {
      const decoded = this.#decode(cached.value, schema);
      if (decoded !== null) return ok(decoded);
    }

    const pending = this.#inFlight.get(key);
    if (pending !== undefined) {
      try {
        return ok((await pending) as T);
      } catch (cause: unknown) {
        return err(toCloudPilotError(cause, { key }));
      }
    }

    const promise = load();
    this.#inFlight.set(key, promise);

    try {
      const value = await promise;
      await this.set(key, value, ttl);
      return ok(value);
    } catch (cause: unknown) {
      // Rethrown to the caller, never stored. Caching a transient upstream
      // failure for the operation's TTL turns a blip into an outage.
      return err(toCloudPilotError(cause, { key }));
    } finally {
      this.#inFlight.delete(key);
    }
  }

  public async invalidate(key: string): PortResult<void> {
    await this.#store.delete(key);
    return ok(undefined);
  }

  /**
   * Invalidates every key under a prefix.
   *
   * The keys are laid out tenant-first — `op:v1:{tenant}:{provider}:{account}:…`
   * — precisely so this can clear one tenant and structurally cannot reach
   * another's entries.
   */
  public async invalidatePrefix(prefix: string): PortResult<void> {
    const keys = await this.#store.keysWithPrefix(prefix);
    if (!keys.ok) return ok(undefined);

    for (const key of keys.value) {
      await this.#store.delete(key);
    }

    return ok(undefined);
  }

  async #read(key: string): Promise<Result<CacheItem | null, CloudPilotError>> {
    const item = await this.#store.get(key);
    if (!item.ok) return item;
    if (item.value === null) return ok(null);

    // Read-time expiry. DynamoDB's TTL sweeper is asynchronous and may lag by
    // hours; serving a value past its TTL because a background process was busy
    // would make the operation's declared freshness a suggestion.
    if (item.value.expiresAt * 1000 <= this.#now()) return ok(null);

    return ok(item.value);
  }

  #decode<T>(item: CacheItem | null, schema: ZodType<T>): T | null {
    if (item === null) return null;

    try {
      const parsed = schema.safeParse(JSON.parse(item.value));
      // A shape mismatch is a miss, not an error: a stale format left by an
      // older deployment should cause a recomputation, never a failed request.
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
}
