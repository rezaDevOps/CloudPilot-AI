import type { SecretRef, SecretsPort } from '@cloudpilot/kernel';
import { ConfigurationError, err, ok, type CloudPilotError } from '@cloudpilot/shared';
import type { JsonValue, Result } from '@cloudpilot/types';

import { SECRET_PREFIX } from './schema.js';

/**
 * Secret resolution.
 *
 * Configuration may carry `secret://<ref>` in place of a value. Resolution
 * happens once, at boot, through the kernel's `SecretsPort` — so the store
 * behind it (SSM, Secrets Manager, a local map) is a binding decision, and this
 * package stays free of any cloud SDK.
 *
 * Resolved values are returned separately rather than merged back into the
 * config object, which keeps a plain config safe to log while a secret is only
 * reachable through an explicit lookup.
 */

export interface ResolvedSecrets {
  /** Config path → secret value. */
  get(path: string): string | undefined;
  /** Paths that were resolved, for diagnostics. Never the values. */
  readonly paths: readonly string[];
}

export function isSecretReference(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(SECRET_PREFIX);
}

/** Strips the scheme, yielding the reference the store understands. */
export function secretRefOf(value: string): SecretRef {
  return value.slice(SECRET_PREFIX.length) as SecretRef;
}

/**
 * Walks a config object and resolves every `secret://` reference.
 *
 * Fails on the first unresolvable reference rather than continuing: a service
 * that starts without a credential it declared will fail later, on a request
 * path, where the cause is far harder to see.
 */
export async function resolveSecrets(
  config: Readonly<Record<string, JsonValue>>,
  secrets: SecretsPort,
): Promise<Result<ResolvedSecrets, CloudPilotError>> {
  const found = new Map<string, string>();

  const walk = async (value: JsonValue, path: string): Promise<CloudPilotError | undefined> => {
    if (isSecretReference(value)) {
      const resolved = await secrets.get(secretRefOf(value));
      if (!resolved.ok) {
        return new ConfigurationError('Could not resolve a configured secret', {
          cause: resolved.error,
          // The reference, never the value.
          context: { path, reference: secretRefOf(value) },
        });
      }

      found.set(path, resolved.value.expose());
      return undefined;
    }

    if (isJsonArray(value)) {
      for (const [index, entry] of value.entries()) {
        const failure = await walk(entry, `${path}[${String(index)}]`);
        if (failure !== undefined) return failure;
      }
      return undefined;
    }

    if (typeof value === 'object' && value !== null) {
      for (const [key, entry] of Object.entries(value)) {
        if (entry === undefined) continue;
        const failure = await walk(entry, path === '' ? key : `${path}.${key}`);
        if (failure !== undefined) return failure;
      }
    }

    return undefined;
  };

  const failure = await walk(config, '');
  if (failure !== undefined) return err(failure);

  return ok({
    get: (path: string) => found.get(path),
    paths: [...found.keys()].sort(),
  });
}

/**
 * `Array.isArray` narrows to `any[]`, which loses the element type and defeats
 * the type checker for the rest of the walk. This restores it.
 */
function isJsonArray(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value);
}
