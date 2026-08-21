import type { Namespace, Seconds } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { MemoryPort, SessionId, VectorStorePort } from '../ports/ai.js';
import type { CachePort, StoragePort } from '../ports/data.js';
import type { EventBusPort } from '../ports/messaging.js';
import type { SchedulerPort } from '../ports/scheduling.js';

/**
 * Shared port conformance suites.
 *
 * Every adapter — in-memory today, DynamoDB or EventBridge tomorrow — runs the
 * same suite. This is what turns "swapping an implementation changes no
 * business logic" from a design claim into a tested one: if a DynamoDB
 * `StoragePort` passes the identical assertions the in-memory one does, code
 * written against the port cannot tell them apart.
 *
 * Assertions here describe **observable contract**, never implementation. A
 * suite that reached into an adapter's internals would stop being portable,
 * which would defeat the point.
 */

const ns = 'test' as Namespace;
const userSchema = z.object({ name: z.string(), age: z.number() });

export function runStoragePortConformance(name: string, create: () => StoragePort): void {
  describe(`StoragePort conformance: ${name}`, () => {
    it('returns null for a key that was never written', async () => {
      const storage = create();
      const result = await storage.get(ns, 'absent', userSchema);
      expect(result.ok && result.value).toBeNull();
    });

    it('round-trips a value', async () => {
      const storage = create();
      await storage.put(ns, 'user', { name: 'Ada', age: 36 });

      const result = await storage.get(ns, 'user', userSchema);
      expect(result.ok && result.value).toEqual({ name: 'Ada', age: 36 });
    });

    it('overwrites on repeated put', async () => {
      const storage = create();
      await storage.put(ns, 'user', { name: 'Ada', age: 36 });
      await storage.put(ns, 'user', { name: 'Grace', age: 45 });

      const result = await storage.get(ns, 'user', userSchema);
      expect(result.ok && result.value).toEqual({ name: 'Grace', age: 45 });
    });

    it('fails rather than returning a value that violates the schema', async () => {
      // Stored data outlives the code that wrote it. Returning a mistyped value
      // would push a silent corruption into business logic.
      const storage = create();
      await storage.put(ns, 'user', { name: 'Ada', age: 'not-a-number' });

      const result = await storage.get(ns, 'user', userSchema);
      expect(result.ok).toBe(false);
    });

    it('isolates namespaces, so one plugin cannot read another', async () => {
      const storage = create();
      const other = 'other' as Namespace;

      await storage.put(ns, 'shared-key', { name: 'Mine', age: 1 });
      const leaked = await storage.get(other, 'shared-key', userSchema);

      expect(leaked.ok && leaked.value).toBeNull();
    });

    it('does not let a mutated retrieved object corrupt what is stored', async () => {
      const storage = create();
      await storage.put(ns, 'user', { name: 'Ada', age: 36 });

      const first = await storage.get(ns, 'user', userSchema);
      if (first.ok && first.value !== null) first.value.name = 'Mutated';

      const second = await storage.get(ns, 'user', userSchema);
      expect(second.ok && second.value?.name).toBe('Ada');
    });

    it('reports existence', async () => {
      const storage = create();
      expect((await storage.exists(ns, 'k')).ok).toBe(true);
      expect(await storage.exists(ns, 'k').then((r) => r.ok && r.value)).toBe(false);

      await storage.put(ns, 'k', { name: 'x', age: 1 });
      expect(await storage.exists(ns, 'k').then((r) => r.ok && r.value)).toBe(true);
    });

    it('deletes idempotently', async () => {
      const storage = create();
      await storage.put(ns, 'k', { name: 'x', age: 1 });

      expect((await storage.delete(ns, 'k')).ok).toBe(true);
      expect((await storage.delete(ns, 'k')).ok).toBe(true);
      expect(await storage.get(ns, 'k', userSchema).then((r) => r.ok && r.value)).toBeNull();
    });

    it('lists keys by prefix within a namespace only', async () => {
      const storage = create();
      await storage.put(ns, 'report/2026-01', { name: 'a', age: 1 });
      await storage.put(ns, 'report/2026-02', { name: 'b', age: 2 });
      await storage.put(ns, 'other/x', { name: 'c', age: 3 });
      await storage.put('elsewhere' as Namespace, 'report/leak', { name: 'd', age: 4 });

      const listed = await storage.list(ns, 'report/');
      expect(listed.ok && [...listed.value.items].sort()).toEqual([
        'report/2026-01',
        'report/2026-02',
      ]);
    });
  });
}

export function runCachePortConformance(name: string, create: () => CachePort): void {
  describe(`CachePort conformance: ${name}`, () => {
    const ttl = 60 as Seconds;

    it('misses before anything is cached', async () => {
      const cache = create();
      const result = await cache.get('absent', userSchema);
      expect(result.ok && result.value).toBeNull();
    });

    it('returns a cached value', async () => {
      const cache = create();
      await cache.set('user', { name: 'Ada', age: 36 }, ttl);

      const result = await cache.get('user', userSchema);
      expect(result.ok && result.value).toEqual({ name: 'Ada', age: 36 });
    });

    it('computes on miss and serves from cache thereafter', async () => {
      const cache = create();
      let calls = 0;
      const load = (): Promise<{ name: string; age: number }> => {
        calls += 1;
        return Promise.resolve({ name: 'Ada', age: 36 });
      };

      await cache.getOrSet('k', ttl, load, userSchema);
      await cache.getOrSet('k', ttl, load, userSchema);

      expect(calls).toBe(1);
    });

    it('coalesces concurrent callers onto a single load', async () => {
      // The behaviour that stops ten dashboard requests becoming ten Cost
      // Explorer calls at $0.01 each.
      const cache = create();
      let calls = 0;
      const load = async (): Promise<{ name: string; age: number }> => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { name: 'Ada', age: 36 };
      };

      await Promise.all(
        Array.from({ length: 10 }, () => cache.getOrSet('hot', ttl, load, userSchema)),
      );

      expect(calls).toBe(1);
    });

    it('propagates a loader failure without caching it', async () => {
      const cache = create();
      const failing = (): Promise<{ name: string; age: number }> =>
        Promise.reject(new Error('upstream down'));

      const first = await cache.getOrSet('k', ttl, failing, userSchema);
      expect(first.ok).toBe(false);

      // A cached failure would extend a transient outage for the whole TTL.
      const second = await cache.getOrSet(
        'k',
        ttl,
        () => Promise.resolve({ name: 'recovered', age: 1 }),
        userSchema,
      );
      expect(second.ok && second.value.name).toBe('recovered');
    });

    it('invalidates a single key', async () => {
      const cache = create();
      await cache.set('k', { name: 'Ada', age: 36 }, ttl);
      await cache.invalidate('k');

      expect(await cache.get('k', userSchema).then((r) => r.ok && r.value)).toBeNull();
    });

    it('invalidates by prefix', async () => {
      const cache = create();
      await cache.set('finops:a', { name: 'a', age: 1 }, ttl);
      await cache.set('finops:b', { name: 'b', age: 2 }, ttl);
      await cache.set('other:c', { name: 'c', age: 3 }, ttl);

      await cache.invalidatePrefix('finops:');

      expect(await cache.get('finops:a', userSchema).then((r) => r.ok && r.value)).toBeNull();
      expect(await cache.get('other:c', userSchema).then((r) => r.ok && r.value)).not.toBeNull();
    });

    it('treats a schema mismatch as a miss rather than an error', async () => {
      const cache = create();
      await cache.set('k', { unexpected: true }, ttl);

      const result = await cache.get('k', userSchema);
      expect(result.ok && result.value).toBeNull();
    });
  });
}

export function runEventBusPortConformance(name: string, create: () => EventBusPort): void {
  describe(`EventBusPort conformance: ${name}`, () => {
    const payloadSchema = z.object({ total: z.number() });

    const event = (payload: unknown): Parameters<EventBusPort['publish']>[0] => ({
      name: 'test.thing.happened',
      version: 1,
      source: 'tester' as never,
      occurredAt: '2026-08-05T00:00:00.000Z' as never,
      correlationId: 'corr-1' as never,
      payload: payload as never,
    });

    it('delivers to a matching subscriber', async () => {
      const bus = create();
      const received: number[] = [];

      bus.subscribe({
        eventName: 'test.thing.happened',
        version: 1,
        schema: payloadSchema,
        handle: (payload) => {
          received.push(payload.total);
          return Promise.resolve({ ok: true, value: undefined });
        },
      });

      await bus.publish(event({ total: 42 }));
      expect(received).toEqual([42]);
    });

    it('publishes successfully when nobody is listening', async () => {
      const bus = create();
      expect((await bus.publish(event({ total: 1 }))).ok).toBe(true);
    });

    it('does not deliver across differing payload versions', async () => {
      const bus = create();
      let delivered = false;

      bus.subscribe({
        eventName: 'test.thing.happened',
        version: 2,
        schema: payloadSchema,
        handle: () => {
          delivered = true;
          return Promise.resolve({ ok: true, value: undefined });
        },
      });

      await bus.publish(event({ total: 1 }));
      expect(delivered).toBe(false);
    });

    it('rejects a payload that fails the consumer schema instead of delivering it', async () => {
      // The consumer-driven contract: a producer changing shape must not hand a
      // handler an undefined field.
      const bus = create();
      let delivered = false;

      bus.subscribe({
        eventName: 'test.thing.happened',
        version: 1,
        schema: payloadSchema,
        handle: () => {
          delivered = true;
          return Promise.resolve({ ok: true, value: undefined });
        },
      });

      const result = await bus.publish(event({ wrong: 'shape' }));

      expect(delivered).toBe(false);
      expect(result.ok).toBe(true);
    });

    it('does not fail the publisher when a handler throws', async () => {
      const bus = create();

      bus.subscribe({
        eventName: 'test.thing.happened',
        version: 1,
        schema: payloadSchema,
        handle: () => {
          throw new Error('handler exploded');
        },
      });

      expect((await bus.publish(event({ total: 1 }))).ok).toBe(true);
    });

    it('isolates handlers, so one failing does not starve the others', async () => {
      const bus = create();
      let secondRan = false;

      bus.subscribe({
        eventName: 'test.thing.happened',
        version: 1,
        schema: payloadSchema,
        handle: () => {
          throw new Error('first fails');
        },
      });
      bus.subscribe({
        eventName: 'test.thing.happened',
        version: 1,
        schema: payloadSchema,
        handle: () => {
          secondRan = true;
          return Promise.resolve({ ok: true, value: undefined });
        },
      });

      await bus.publish(event({ total: 1 }));
      expect(secondRan).toBe(true);
    });

    it('stops delivering after unsubscribe', async () => {
      const bus = create();
      let count = 0;

      const unsubscribe = bus.subscribe({
        eventName: 'test.thing.happened',
        version: 1,
        schema: payloadSchema,
        handle: () => {
          count += 1;
          return Promise.resolve({ ok: true, value: undefined });
        },
      });

      await bus.publish(event({ total: 1 }));
      unsubscribe();
      await bus.publish(event({ total: 2 }));

      expect(count).toBe(1);
    });
  });
}

export function runSchedulerPortConformance(name: string, create: () => SchedulerPort): void {
  describe(`SchedulerPort conformance: ${name}`, () => {
    const weekly = {
      name: 'weekly-cost-report',
      trigger: { kind: 'cron', expression: '0 8 ? * MON *', timezone: 'UTC' },
      operationId: 'finops.reports.weekly.generate',
      input: {},
      enabled: true,
    } as const;

    it('registers a schedule', async () => {
      const scheduler = create();
      const result = await scheduler.schedule(weekly);
      expect(result.ok).toBe(true);
    });

    it('lists registered schedules', async () => {
      const scheduler = create();
      await scheduler.schedule(weekly);

      const listed = await scheduler.list();
      expect(listed.ok && listed.value).toHaveLength(1);
    });

    it('is idempotent for an identical re-registration', async () => {
      // Re-running startup must not accumulate duplicate schedules.
      const scheduler = create();
      await scheduler.schedule(weekly);
      await scheduler.schedule(weekly);

      const listed = await scheduler.list();
      expect(listed.ok && listed.value).toHaveLength(1);
    });

    it('rejects a different schedule reusing an existing name', async () => {
      const scheduler = create();
      await scheduler.schedule(weekly);

      const conflicting = await scheduler.schedule({ ...weekly, operationId: 'something.else' });
      expect(conflicting.ok).toBe(false);
    });

    it('cancels', async () => {
      const scheduler = create();
      const handle = await scheduler.schedule(weekly);
      if (!handle.ok) throw new Error('scheduling failed');

      await scheduler.cancel(handle.value);
      const listed = await scheduler.list();
      expect(listed.ok && listed.value).toHaveLength(0);
    });

    it('cancels an unknown handle without failing', async () => {
      const scheduler = create();
      expect((await scheduler.cancel('never-registered' as never)).ok).toBe(true);
    });
  });
}

export function runVectorStorePortConformance(name: string, create: () => VectorStorePort): void {
  describe(`VectorStorePort conformance: ${name}`, () => {
    it('returns nothing for an empty namespace', async () => {
      const store = create();
      const result = await store.query(ns, { vector: [1, 0, 0], topK: 5 });
      expect(result.ok && result.value).toEqual([]);
    });

    it('ranks the nearest vector first', async () => {
      const store = create();
      await store.upsert(ns, [
        { id: 'near', vector: [1, 0, 0], metadata: {} },
        { id: 'far', vector: [0, 1, 0], metadata: {} },
      ]);

      const result = await store.query(ns, { vector: [0.9, 0.1, 0], topK: 2 });
      expect(result.ok && result.value[0]?.id).toBe('near');
    });

    it('honours topK', async () => {
      const store = create();
      await store.upsert(ns, [
        { id: 'a', vector: [1, 0, 0], metadata: {} },
        { id: 'b', vector: [0.9, 0.1, 0], metadata: {} },
        { id: 'c', vector: [0.8, 0.2, 0], metadata: {} },
      ]);

      const result = await store.query(ns, { vector: [1, 0, 0], topK: 2 });
      expect(result.ok && result.value).toHaveLength(2);
    });

    it('applies the metadata filter BEFORE ranking', async () => {
      // Filtering after ranking would change which results survive topK — the
      // reason `filter` is part of the contract rather than a caller concern.
      const store = create();
      await store.upsert(ns, [
        { id: 'nearest', vector: [1, 0, 0], metadata: { kind: 'excluded' } },
        { id: 'wanted', vector: [0, 1, 0], metadata: { kind: 'included' } },
      ]);

      const result = await store.query(ns, {
        vector: [1, 0, 0],
        topK: 1,
        filter: { kind: 'included' },
      });

      expect(result.ok && result.value[0]?.id).toBe('wanted');
    });

    it('replaces a record on repeated upsert of the same id', async () => {
      const store = create();
      await store.upsert(ns, [{ id: 'x', vector: [1, 0, 0], metadata: { v: 1 } }]);
      await store.upsert(ns, [{ id: 'x', vector: [1, 0, 0], metadata: { v: 2 } }]);

      const result = await store.query(ns, { vector: [1, 0, 0], topK: 10 });
      expect(result.ok && result.value).toHaveLength(1);
      expect(result.ok && result.value[0]?.metadata['v']).toBe(2);
    });

    it('isolates namespaces', async () => {
      const store = create();
      await store.upsert(ns, [{ id: 'mine', vector: [1, 0, 0], metadata: {} }]);

      const other = await store.query('other' as Namespace, { vector: [1, 0, 0], topK: 5 });
      expect(other.ok && other.value).toEqual([]);
    });

    it('deletes', async () => {
      const store = create();
      await store.upsert(ns, [{ id: 'x', vector: [1, 0, 0], metadata: {} }]);
      await store.delete(ns, ['x']);

      const result = await store.query(ns, { vector: [1, 0, 0], topK: 5 });
      expect(result.ok && result.value).toEqual([]);
    });
  });
}

export function runMemoryPortConformance(name: string, create: () => MemoryPort): void {
  describe(`MemoryPort conformance: ${name}`, () => {
    const session = 'session-1' as SessionId;

    it('recalls nothing for an unknown session', async () => {
      const memory = create();
      const result = await memory.recall(session, { limit: 10 });
      expect(result.ok && result.value).toEqual([]);
    });

    it('recalls appended entries in order', async () => {
      const memory = create();
      await memory.append(session, { role: 'user', content: 'first' });
      await memory.append(session, { role: 'assistant', content: 'second' });

      const result = await memory.recall(session, { limit: 10 });
      expect(result.ok && result.value.map((e) => e.content)).toEqual(['first', 'second']);
    });

    it('honours the limit, returning the most recent entries', async () => {
      const memory = create();
      for (const content of ['a', 'b', 'c']) {
        await memory.append(session, { role: 'user', content });
      }

      const result = await memory.recall(session, { limit: 2 });
      expect(result.ok && result.value.map((e) => e.content)).toEqual(['b', 'c']);
    });

    it('isolates sessions', async () => {
      const memory = create();
      await memory.append(session, { role: 'user', content: 'private' });

      const other = await memory.recall('session-2' as SessionId, { limit: 10 });
      expect(other.ok && other.value).toEqual([]);
    });

    it('forgets a session', async () => {
      const memory = create();
      await memory.append(session, { role: 'user', content: 'x' });
      await memory.forget(session);

      const result = await memory.recall(session, { limit: 10 });
      expect(result.ok && result.value).toEqual([]);
    });
  });
}
