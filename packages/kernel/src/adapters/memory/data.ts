import {
  InfrastructureError,
  ValidationError,
  err,
  ok,
  toCloudPilotError,
} from '@cloudpilot/shared';
import type { Namespace, Page, PageToken, Seconds } from '@cloudpilot/types';
import type { ZodType } from 'zod';

import type { PortResult } from '../../ports/common.js';
import type { CachePort, StoragePort } from '../../ports/data.js';

/**
 * In-memory `StoragePort`.
 *
 * Values are stored as JSON strings rather than object references, so a caller
 * mutating a retrieved object cannot corrupt what is "persisted". Without that,
 * tests would pass against this adapter and fail against S3 — exactly the
 * divergence the conformance suite exists to prevent.
 */
export class InMemoryStorage implements StoragePort {
  readonly #entries = new Map<string, string>();

  public get<T>(namespace: Namespace, key: string, schema: ZodType<T>): PortResult<T | null> {
    const raw = this.#entries.get(compositeKey(namespace, key));
    if (raw === undefined) return Promise.resolve(ok(null));

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause: unknown) {
      return Promise.resolve(
        err(new InfrastructureError('Stored value is not valid JSON', { cause, context: { key } })),
      );
    }

    const validated = schema.safeParse(parsed);
    if (!validated.success) {
      return Promise.resolve(
        err(
          new ValidationError('Stored value does not match the expected schema', {
            context: { key, issues: validated.error.issues.map((i) => i.message) },
          }),
        ),
      );
    }

    return Promise.resolve(ok(validated.data));
  }

  public put(namespace: Namespace, key: string, value: unknown): PortResult<void> {
    try {
      this.#entries.set(compositeKey(namespace, key), JSON.stringify(value));
      return Promise.resolve(ok(undefined));
    } catch (cause: unknown) {
      return Promise.resolve(
        err(toCloudPilotError(cause, { key, reason: 'value is not JSON-serializable' })),
      );
    }
  }

  public delete(namespace: Namespace, key: string): PortResult<void> {
    this.#entries.delete(compositeKey(namespace, key));
    return Promise.resolve(ok(undefined));
  }

  public exists(namespace: Namespace, key: string): PortResult<boolean> {
    return Promise.resolve(ok(this.#entries.has(compositeKey(namespace, key))));
  }

  public list(namespace: Namespace, prefix: string, _token?: PageToken): PortResult<Page<string>> {
    const namespacePrefix = compositeKey(namespace, prefix);
    const items = [...this.#entries.keys()]
      .filter((key) => key.startsWith(namespacePrefix))
      .map((key) => key.slice(namespace.length + SEPARATOR.length))
      .sort();

    return Promise.resolve(ok({ items }));
  }

  /** Test affordance. Not part of `StoragePort`. */
  public clear(): void {
    this.#entries.clear();
  }
}

interface CacheEntry {
  readonly value: string;
  readonly expiresAtMs: number;
}

/**
 * In-memory `CachePort` with TTL.
 *
 * `getOrSet` deduplicates concurrent callers for the same key onto a single
 * `load`. Without that, ten simultaneous dashboard requests would each issue a
 * Cost Explorer call at $0.01 apiece — the stampede this port exists to stop.
 */
export class InMemoryCache implements CachePort {
  readonly #entries = new Map<string, CacheEntry>();
  readonly #inFlight = new Map<string, Promise<unknown>>();
  readonly #now: () => number;

  public constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  public get<T>(key: string, schema: ZodType<T>): PortResult<T | null> {
    const entry = this.#entries.get(key);
    if (entry === undefined) return Promise.resolve(ok(null));

    if (entry.expiresAtMs <= this.#now()) {
      this.#entries.delete(key);
      return Promise.resolve(ok(null));
    }

    const validated = schema.safeParse(JSON.parse(entry.value));
    // A schema mismatch is treated as a miss, not an error: a stale shape in a
    // cache should degrade to a recomputation, never fail the request.
    return Promise.resolve(ok(validated.success ? validated.data : null));
  }

  public set(key: string, value: unknown, ttl: Seconds): PortResult<void> {
    this.#entries.set(key, {
      value: JSON.stringify(value),
      expiresAtMs: this.#now() + ttl * 1_000,
    });
    return Promise.resolve(ok(undefined));
  }

  public async getOrSet<T>(
    key: string,
    ttl: Seconds,
    load: () => Promise<T>,
    schema: ZodType<T>,
  ): PortResult<T> {
    const cached = await this.get(key, schema);
    if (cached.ok && cached.value !== null) return ok(cached.value);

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
      return err(toCloudPilotError(cause, { key }));
    } finally {
      this.#inFlight.delete(key);
    }
  }

  public invalidate(key: string): PortResult<void> {
    this.#entries.delete(key);
    return Promise.resolve(ok(undefined));
  }

  public invalidatePrefix(prefix: string): PortResult<void> {
    for (const key of this.#entries.keys()) {
      if (key.startsWith(prefix)) this.#entries.delete(key);
    }
    return Promise.resolve(ok(undefined));
  }

  public clear(): void {
    this.#entries.clear();
    this.#inFlight.clear();
  }
}

/**
 * A NUL separator cannot occur inside a namespace or key, so two different
 * pairs can never produce the same composite string. A `:` join permits
 * exactly that collision — `("a:b", "c")` and `("a", "b:c")` — which would
 * let one plugin read another plugin data.
 */
const SEPARATOR = '\u0000';

function compositeKey(namespace: Namespace, key: string): string {
  return `${namespace}${SEPARATOR}${key}`;
}
