import type { Namespace, Page, PageToken, Seconds } from '@cloudpilot/types';
import type { ZodType } from 'zod';

import type { PortResult } from './common.js';
import { createPortToken, type PortToken } from './token.js';

/**
 * Durable key–value storage.
 *
 * Every method takes a `Namespace`, and the host binds a namespace scoped to the
 * calling plugin. That is the runtime counterpart to the compile-time rule that
 * plugins may not import one another: isolation holds even though every plugin
 * shares one bucket or table.
 *
 * `get` requires a schema because stored data outlives the code that wrote it.
 * A deployment that changes a shape would otherwise hand business logic a value
 * that is the wrong type but passes `as T` — validating on read turns a silent
 * corruption into a typed failure at the boundary.
 */
export interface StoragePort {
  get<T>(namespace: Namespace, key: string, schema: ZodType<T>): PortResult<T | null>;
  put(namespace: Namespace, key: string, value: unknown): PortResult<void>;
  delete(namespace: Namespace, key: string): PortResult<void>;
  list(namespace: Namespace, prefix: string, token?: PageToken): PortResult<Page<string>>;
  exists(namespace: Namespace, key: string): PortResult<boolean>;
}

/**
 * Best-effort caching.
 *
 * A cache miss is never an error, and a cache failure must never fail the
 * operation it was meant to accelerate — implementations degrade to calling the
 * loader directly.
 */
export interface CachePort {
  get<T>(key: string, schema: ZodType<T>): PortResult<T | null>;
  set(key: string, value: unknown, ttl: Seconds): PortResult<void>;

  /**
   * Returns the cached value, or computes, stores and returns it.
   *
   * The primary method, and the reason this port exists in the MVP: Cost
   * Explorer bills $0.01 per request, so an uncached dashboard refresh loop is
   * a genuine cost incident. Concurrent callers for the same key should
   * coalesce onto one `load` rather than stampeding.
   */
  getOrSet<T>(key: string, ttl: Seconds, load: () => Promise<T>, schema: ZodType<T>): PortResult<T>;

  invalidate(key: string): PortResult<void>;
  invalidatePrefix(prefix: string): PortResult<void>;
}

export const STORAGE_PORT: PortToken<StoragePort> = createPortToken(
  'data.storage',
  'Durable namespaced key-value storage',
);

export const CACHE_PORT: PortToken<CachePort> = createPortToken(
  'data.cache',
  'Best-effort TTL cache',
);
