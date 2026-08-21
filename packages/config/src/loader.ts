import { ConfigurationError, err, ok } from '@cloudpilot/shared';
import type { JsonValue, Result } from '@cloudpilot/types';

import {
  ENV_MAPPING,
  platformConfigSchema,
  SENSITIVE_PATHS,
  type PlatformConfig,
} from './schema.js';

/**
 * Configuration loading.
 *
 * **This module is the only place in the platform that reads `process.env`.**
 * An ESLint rule enforces that everywhere else, because configuration read deep
 * in a call stack makes a dependency invisible, a test non-hermetic and a
 * deployment failure appear as a runtime error hours after boot.
 *
 * Configuration is parsed once, at startup, and passed downward as a value.
 */

/** The environment, injectable so tests never mutate the real one. */
export type EnvSource = Readonly<Record<string, string | undefined>>;

export interface LoadConfigOptions {
  /** Defaults to `process.env`. */
  readonly env?: EnvSource;
  /** Overrides applied after the environment, for tests and CLI flags. */
  readonly overrides?: Readonly<Record<string, JsonValue>>;
}

/**
 * Loads and validates platform configuration.
 *
 * Reports **every** problem rather than the first. An operator fixing a
 * deployment one variable per restart is a poor experience, and each restart of
 * a container that fails at boot costs minutes.
 */
export function loadConfig(
  options: LoadConfigOptions = {},
): Result<PlatformConfig, ConfigurationError> {
  // eslint-disable-next-line no-restricted-properties -- the sanctioned reader; see module doc
  const env = options.env ?? process.env;

  const raw: Record<string, unknown> = {};

  for (const [variable, path] of Object.entries(ENV_MAPPING)) {
    const value = env[variable];
    if (value === undefined || value === '') continue;

    assignPath(raw, path, coerce(value));
  }

  for (const [path, value] of Object.entries(options.overrides ?? {})) {
    assignPath(raw, path, value);
  }

  const parsed = platformConfigSchema.safeParse(raw);

  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const path = issue.path.join('.') || '(root)';
      const variable = variableFor(path);
      // Naming the variable, not just the config path, is the difference
      // between an actionable error and a puzzle.
      return variable === undefined
        ? `${path}: ${issue.message}`
        : `${variable} (${path}): ${issue.message}`;
    });

    return err(
      new ConfigurationError('Platform configuration is invalid', { context: { issues } }),
    );
  }

  const config = parsed.data;

  // Checked after parsing so the message can be specific. A single environment
  // variable must never be able to disable authorization in production.
  if (config.nodeEnv === 'production' && config.security.allowInsecureLocalAuth) {
    return err(
      new ConfigurationError('Insecure local authentication cannot be enabled in production', {
        context: {
          variable: 'CLOUDPILOT_ALLOW_INSECURE_LOCAL_AUTH',
          hint: 'remove the variable, or run with NODE_ENV != production',
        },
      }),
    );
  }

  return ok(config);
}

/** The environment variable that feeds a config path, when one does. */
export function variableFor(path: string): string | undefined {
  return Object.entries(ENV_MAPPING).find(([, mapped]) => mapped === path)?.[0];
}

/** Every variable the platform understands, for `--help` and deployment docs. */
export function knownVariables(): readonly { variable: string; path: string }[] {
  return Object.entries(ENV_MAPPING)
    .map(([variable, path]) => ({ variable, path }))
    .sort((a, b) => a.variable.localeCompare(b.variable));
}

/**
 * Reports variables that look intended for CloudPilot but are not read.
 *
 * A typo in a deployment variable is otherwise completely silent: the value is
 * ignored, the default applies, and nothing indicates why the setting had no
 * effect.
 *
 * `hostVariables` exists because this package cannot see the whole truth. A
 * composition root may read variables that select *which adapters to build* —
 * a decision made before a `PlatformConfig` exists, so it cannot be one of its
 * fields. Those are read, and warning about them would make this warning a lie;
 * a warning that fires on correct configuration is one operators learn to skip,
 * and then it no longer catches the typo it exists for.
 *
 * The host passes what it reads rather than this package guessing, so a variable
 * appears here only because someone deliberately declared it.
 */
export function unrecognisedVariables(
  env: EnvSource,
  hostVariables: readonly string[] = [],
): readonly string[] {
  const known = new Set([...Object.keys(ENV_MAPPING), ...hostVariables]);

  return Object.keys(env)
    .filter((variable) => variable.startsWith('CLOUDPILOT_'))
    .filter((variable) => !known.has(variable))
    .sort();
}

/**
 * A copy safe to log.
 *
 * Redaction is driven by `SENSITIVE_PATHS` rather than by inspecting values, so
 * a new credential-bearing field is protected by adding one entry rather than
 * by hoping a heuristic catches it.
 */
export function redactConfig(config: PlatformConfig): Readonly<Record<string, JsonValue>> {
  const clone: Record<string, JsonValue> = JSON.parse(JSON.stringify(config)) as Record<
    string,
    JsonValue
  >;

  for (const path of SENSITIVE_PATHS) {
    if (path in clone) clone[path] = '[REDACTED]';
  }

  return clone;
}

/**
 * Coerces an environment string.
 *
 * Deliberately conservative: only exact booleans are converted. Numbers are
 * left as strings for Zod's `coerce` to handle against a declared type, so a
 * region like `us-east-1` is never mangled and a value that should be numeric
 * fails loudly rather than silently becoming `NaN`.
 */
function coerce(value: string): JsonValue {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
}

function assignPath(target: Record<string, unknown>, path: string, value: JsonValue): void {
  const segments = path.split('.');
  let cursor = target;

  for (const segment of segments.slice(0, -1)) {
    const existing = cursor[segment];
    if (typeof existing !== 'object' || existing === null) {
      cursor[segment] = {};
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }

  const leaf = segments.at(-1);
  if (leaf !== undefined) cursor[leaf] = value;
}
