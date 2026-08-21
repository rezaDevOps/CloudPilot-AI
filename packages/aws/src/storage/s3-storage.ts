import type { PortResult, StoragePort } from '@cloudpilot/kernel';
import { InfrastructureError, err, ok, type CloudPilotError } from '@cloudpilot/shared';
import type { Namespace, Page, PageToken, Result } from '@cloudpilot/types';
import type { ZodType } from 'zod';

import type { ObjectStore } from '../clients.js';

/**
 * Durable storage backed by S3.
 *
 * Used for the one artefact the product persists: the weekly cost report the
 * scheduled worker generates. Everything else the platform holds is either
 * re-derivable from Cost Explorer or a cache.
 *
 * **The namespace is a key prefix, not a bucket.** `StoragePort` takes a
 * `Namespace` on every call so a host can scope a plugin's storage without the
 * plugin knowing; mapping that to a prefix inside one bucket keeps the
 * infrastructure to a single resource with a single policy, and keeps a plugin
 * from being able to name a bucket at all.
 *
 * Keys are contained: a namespace or key containing `..` is rejected rather than
 * normalised, because a traversal that silently resolves somewhere valid is
 * worse than one that fails.
 */
export interface S3StorageOptions {
  readonly store: ObjectStore;
  /**
   * Prefix every key sits under, e.g. `reports`.
   *
   * The IAM policy grants `s3:PutObject` on `{bucket}/reports/*` and nothing
   * else, so this is not merely tidiness — it is the boundary the policy names.
   */
  readonly rootPrefix: string;
}

export class S3Storage implements StoragePort {
  readonly #store: ObjectStore;
  readonly #rootPrefix: string;

  public constructor(options: S3StorageOptions) {
    this.#store = options.store;
    this.#rootPrefix = trimSlashes(options.rootPrefix);
  }

  public async get<T>(namespace: Namespace, key: string, schema: ZodType<T>): PortResult<T | null> {
    const path = this.#path(namespace, key);
    if (!path.ok) return path;

    const body = await this.#store.get(path.value);
    if (!body.ok) return body;
    if (body.value === null) return ok(null);

    try {
      const parsed = schema.safeParse(JSON.parse(body.value));
      if (!parsed.success) {
        // Unlike a cache, a shape mismatch here is a real problem: something
        // wrote a document this reader cannot understand, and silently
        // returning null would hide it.
        return err(
          new InfrastructureError('Stored object does not match its schema', {
            context: { namespace, key },
          }),
        );
      }
      return ok(parsed.data);
    } catch (cause: unknown) {
      return err(
        new InfrastructureError('Stored object is not valid JSON', {
          cause,
          context: { namespace, key },
        }),
      );
    }
  }

  public async put(namespace: Namespace, key: string, value: unknown): PortResult<void> {
    const path = this.#path(namespace, key);
    if (!path.ok) return path;

    return await this.#store.put(path.value, JSON.stringify(value));
  }

  public async delete(namespace: Namespace, key: string): PortResult<void> {
    const path = this.#path(namespace, key);
    if (!path.ok) return path;

    return await this.#store.delete(path.value);
  }

  public async list(
    namespace: Namespace,
    prefix: string,
    token?: PageToken,
  ): PortResult<Page<string>> {
    const scope = this.#path(namespace, prefix);
    if (!scope.ok) return scope;

    const listed = await this.#store.list(scope.value, token);
    if (!listed.ok) return listed;

    // The caller supplied a namespace and expects keys within it, not the
    // bucket layout this adapter happens to use.
    const namespacePrefix = `${this.#rootPrefix}/${namespace}/`;

    const page: Page<string> = {
      items: listed.value.items.map((item) =>
        item.startsWith(namespacePrefix) ? item.slice(namespacePrefix.length) : item,
      ),
      ...(listed.value.nextToken === undefined
        ? {}
        : { nextToken: listed.value.nextToken as PageToken }),
    };

    return ok(page);
  }

  public async exists(namespace: Namespace, key: string): PortResult<boolean> {
    const path = this.#path(namespace, key);
    if (!path.ok) return path;

    return await this.#store.exists(path.value);
  }

  /**
   * Builds the object key, rejecting anything that could escape its namespace.
   *
   * Rejected rather than normalised. A key containing `..` is a bug or an
   * attack; resolving it to something valid would hide which.
   */
  #path(namespace: Namespace, key: string): Result<string, CloudPilotError> {
    if (contains(namespace) || contains(key)) {
      return err(
        new InfrastructureError('Storage key may not contain path traversal segments', {
          context: { namespace, key },
        }),
      );
    }

    return ok(`${this.#rootPrefix}/${namespace}/${trimSlashes(key)}`);
  }
}

function contains(value: string): boolean {
  return value.includes('..') || value.startsWith('/');
}

function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, '');
}
