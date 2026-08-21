import { InfrastructureError, err, ok } from '@cloudpilot/shared';
import type { Namespace } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { ObjectStore } from '../clients.js';
import { S3Storage } from './s3-storage.js';

/**
 * Durable storage for the one artefact the product persists.
 *
 * The assertions that matter are containment — a key cannot escape its
 * namespace — and disclosure: an S3 error names the bucket, and a bucket name in
 * a client-visible failure is infrastructure disclosure.
 */

const schema = z.object({ total: z.string() });
const NAMESPACE = 'finops' as Namespace;

function store(): {
  readonly port: ObjectStore;
  readonly objects: Map<string, string>;
  fail: boolean;
} {
  const objects = new Map<string, string>();

  const state = {
    objects,
    fail: false,
    port: {
      get: (key: string) =>
        Promise.resolve(
          state.fail ? err(new InfrastructureError('s3 down')) : ok(objects.get(key) ?? null),
        ),
      put: (key: string, body: string) => {
        if (state.fail) return Promise.resolve(err(new InfrastructureError('s3 down')));
        objects.set(key, body);
        return Promise.resolve(ok(undefined));
      },
      delete: (key: string) => {
        objects.delete(key);
        return Promise.resolve(ok(undefined));
      },
      exists: (key: string) => Promise.resolve(ok(objects.has(key))),
      list: (prefix: string) =>
        Promise.resolve(ok({ items: [...objects.keys()].filter((key) => key.startsWith(prefix)) })),
    },
  };

  return state;
}

describe('namespacing', () => {
  it('writes under the root prefix the IAM policy names', async () => {
    // The policy grants `s3:PutObject` on `{bucket}/reports/*` and nothing else,
    // so this prefix is a boundary rather than tidiness.
    const state = store();
    const storage = new S3Storage({ store: state.port, rootPrefix: 'reports' });

    await storage.put(NAMESPACE, '2026-08-17.json', { total: '814.40' });

    expect([...state.objects.keys()]).toEqual(['reports/finops/2026-08-17.json']);
  });

  it('round-trips a document', async () => {
    const state = store();
    const storage = new S3Storage({ store: state.port, rootPrefix: 'reports' });

    await storage.put(NAMESPACE, 'weekly.json', { total: '814.40' });
    const read = await storage.get(NAMESPACE, 'weekly.json', schema);

    expect(read.ok && read.value).toEqual({ total: '814.40' });
  });

  it('returns null for an object that is not there', async () => {
    const state = store();
    const storage = new S3Storage({ store: state.port, rootPrefix: 'reports' });

    const read = await storage.get(NAMESPACE, 'missing.json', schema);
    expect(read.ok && read.value).toBeNull();
  });

  it('lists keys relative to the namespace, not the bucket layout', async () => {
    const state = store();
    const storage = new S3Storage({ store: state.port, rootPrefix: 'reports' });

    await storage.put(NAMESPACE, '2026-08-10.json', { total: '1.00' });
    await storage.put(NAMESPACE, '2026-08-17.json', { total: '2.00' });

    const listed = await storage.list(NAMESPACE, '2026');

    expect(listed.ok && listed.value.items).toEqual(['2026-08-10.json', '2026-08-17.json']);
  });
});

describe('containment', () => {
  it.each(['../secrets', 'a/../../etc/passwd', '/absolute'])(
    'rejects the key %s rather than normalising it',
    async (key) => {
      // A traversal that silently resolves somewhere valid hides whether it was
      // a bug or an attack.
      const state = store();
      const storage = new S3Storage({ store: state.port, rootPrefix: 'reports' });

      const result = await storage.put(NAMESPACE, key, {});

      expect(result.ok).toBe(false);
      expect(state.objects.size).toBe(0);
    },
  );

  it('rejects a traversing namespace too', async () => {
    const state = store();
    const storage = new S3Storage({ store: state.port, rootPrefix: 'reports' });

    expect((await storage.put('../other' as Namespace, 'k.json', {})).ok).toBe(false);
  });
});

describe('a malformed document is reported, not swallowed', () => {
  it('fails when the stored shape does not match', async () => {
    // Unlike a cache, silently returning null would hide that something wrote a
    // document this reader cannot understand.
    const state = store();
    state.objects.set('reports/finops/x.json', JSON.stringify({ legacy: true }));

    const storage = new S3Storage({ store: state.port, rootPrefix: 'reports' });
    const read = await storage.get(NAMESPACE, 'x.json', schema);

    expect(read.ok).toBe(false);
    expect(!read.ok && read.error.message).toMatch(/does not match/i);
  });

  it('fails on unparseable bytes', async () => {
    const state = store();
    state.objects.set('reports/finops/x.json', 'not json');

    const storage = new S3Storage({ store: state.port, rootPrefix: 'reports' });
    expect((await storage.get(NAMESPACE, 'x.json', schema)).ok).toBe(false);
  });
});

describe('failures disclose no infrastructure', () => {
  it('carries the key and the operation, never a bucket name', async () => {
    const state = store();
    state.fail = true;

    const storage = new S3Storage({ store: state.port, rootPrefix: 'reports' });
    const result = await storage.put(NAMESPACE, 'weekly.json', {});

    expect(result.ok).toBe(false);
    expect(JSON.stringify(!result.ok ? result.error.context : {})).not.toMatch(/bucket|arn:aws/i);
  });
});
