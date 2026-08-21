import { SemVer, ValidationError, err, ok } from '@cloudpilot/shared';
import type { PluginId, Result } from '@cloudpilot/types';
import { z } from 'zod';

import type { PluginDefinition } from './definition.js';
import type { PluginManifest } from './manifest.js';

/** Lowercase, dot-separated. Used verbatim as a storage, metric and event namespace. */
const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;

/** Namespaced verb, e.g. `aws:ce:GetCostAndUsage`. */
const ACTION_PATTERN = /^[a-z][a-z0-9]*(?::[A-Za-z0-9_*-]+)+$/;

const authorSchema = z.object({
  name: z.string().min(1),
  email: z.string().email().optional(),
  url: z.string().url().optional(),
});

const permissionSchema = z.object({
  action: z.string().regex(ACTION_PATTERN, 'Expected a namespaced action such as aws:ce:Get*'),
  resource: z.string().min(1).optional(),
  // Required, and not permitted to be a placeholder: this field's whole purpose
  // is to make a permission diff reviewable.
  reason: z.string().min(10, 'Explain why this permission is needed; a reviewer will read it'),
});

const capabilitySchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['agent', 'operation', 'report', 'insight']),
  summary: z.string().min(1),
});

const portTokenSchema = z.object({
  key: z.string().min(1),
  description: z.string(),
});

/**
 * Structural validation of a manifest.
 *
 * Runs before any plugin code executes, so a malformed plugin is rejected while
 * the failure is still cheap and unambiguously attributable.
 */
export const manifestSchema = z.object({
  id: z.string().regex(PLUGIN_ID_PATTERN, 'Plugin id must be lowercase and dot/dash separated'),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().min(1),
  author: authorSchema,
  license: z.string().min(1),
  minimumPlatformVersion: z.string().min(1),
  requiredPorts: z.array(portTokenSchema),
  optionalPorts: z.array(portTokenSchema),
  permissions: z.array(permissionSchema),
  capabilities: z.array(capabilitySchema),
  transports: z.array(z.enum(['rest', 'mcp', 'cli', 'graphql'])).min(1),
});

export interface ManifestValidationIssue {
  readonly path: string;
  readonly message: string;
}

/**
 * Validates a candidate plugin.
 *
 * Reports **every** problem rather than the first, because a plugin author
 * fixing a manifest one error per build cycle is a poor experience and
 * encourages guessing.
 */
export function validateManifest(candidate: unknown): Result<PluginDefinition, ValidationError> {
  if (typeof candidate !== 'object' || candidate === null) {
    return err(new ValidationError('Plugin module did not export a plugin definition'));
  }

  const issues: ManifestValidationIssue[] = [];
  const record = candidate as Record<string, unknown>;

  // A manifest may express versions either as `SemVer` instances (the normal
  // case, from a TypeScript plugin) or as strings (when read from JSON). Both
  // are narrowed explicitly rather than coerced, so an unexpected shape becomes
  // a validation failure instead of the string "[object Object]".
  const serializable = {
    ...record,
    version: versionToString(record['version']),
    minimumPlatformVersion: versionToString(record['minimumPlatformVersion']),
  };

  const parsed = manifestSchema.safeParse(serializable);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      issues.push({ path: issue.path.join('.'), message: issue.message });
    }
  }

  if (typeof record['register'] !== 'function') {
    issues.push({ path: 'register', message: 'register() is required' });
  }

  for (const hook of ['onLoad', 'onStart', 'onStop', 'onUpgrade', 'health']) {
    const value = record[hook];
    if (value !== undefined && typeof value !== 'function') {
      issues.push({ path: hook, message: `${hook} must be a function when present` });
    }
  }

  // Declaring a port as both required and optional is contradictory, and the
  // resulting behaviour would depend on evaluation order.
  const required = new Set(toKeys(record['requiredPorts']));
  const overlapping = toKeys(record['optionalPorts']).filter((key) => required.has(key));
  if (overlapping.length > 0) {
    issues.push({
      path: 'optionalPorts',
      message: `Ports declared both required and optional: ${overlapping.join(', ')}`,
    });
  }

  const duplicateCapabilities = findDuplicates(toIds(record['capabilities']));
  if (duplicateCapabilities.length > 0) {
    issues.push({
      path: 'capabilities',
      message: `Duplicate capability ids: ${duplicateCapabilities.join(', ')}`,
    });
  }

  if (issues.length > 0) {
    return err(
      new ValidationError('Plugin manifest is invalid', {
        context: { issues: issues.map((i) => `${i.path}: ${i.message}`) },
      }),
    );
  }

  return ok(candidate as PluginDefinition);
}

/**
 * Confirms the running platform satisfies the plugin's stated minimum.
 *
 * Separate from structural validation because it depends on the *host*, not the
 * plugin: the same manifest is valid on one platform version and not another.
 */
export function checkPlatformCompatibility(
  manifest: Pick<PluginManifest, 'id' | 'minimumPlatformVersion'>,
  platformVersion: SemVer,
): Result<void, ValidationError> {
  if (platformVersion.satisfiesMinimum(manifest.minimumPlatformVersion)) {
    return ok(undefined);
  }

  return err(
    new ValidationError('Plugin requires a newer platform version', {
      context: {
        plugin: manifest.id,
        required: manifest.minimumPlatformVersion.toString(),
        actual: platformVersion.toString(),
      },
    }),
  );
}

/** Parses the string forms a manifest may legitimately use for versions. */
export function parseManifestVersions(
  version: string,
  minimumPlatformVersion: string,
): Result<{ version: SemVer; minimumPlatformVersion: SemVer }, ValidationError> {
  const parsedVersion = SemVer.parse(version);
  if (!parsedVersion.ok) return parsedVersion;

  const parsedMinimum = SemVer.parse(minimumPlatformVersion);
  if (!parsedMinimum.ok) return parsedMinimum;

  return ok({ version: parsedVersion.value, minimumPlatformVersion: parsedMinimum.value });
}

export function asPluginId(value: string): Result<PluginId, ValidationError> {
  if (!PLUGIN_ID_PATTERN.test(value)) {
    return err(new ValidationError('Invalid plugin id', { context: { value } }));
  }
  return ok(value as PluginId);
}

/** Narrows a manifest version field to its string form, or `''` when unusable. */
function versionToString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof SemVer) return value.toString();
  return '';
}

function toKeys(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) =>
      typeof entry === 'object' && entry !== null
        ? (entry as Record<string, unknown>)['key']
        : undefined,
    )
    .filter((key): key is string => typeof key === 'string');
}

function toIds(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) =>
      typeof entry === 'object' && entry !== null
        ? (entry as Record<string, unknown>)['id']
        : undefined,
    )
    .filter((id): id is string => typeof id === 'string');
}

function findDuplicates(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return [...duplicates];
}
