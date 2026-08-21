/**
 * `@cloudpilot/config` — configuration and secret resolution.
 *
 * **The only place in the platform that reads `process.env`.** An ESLint rule
 * enforces that everywhere else, because configuration read deep in a call
 * stack makes a dependency invisible, a test non-hermetic, and a deployment
 * mistake surface hours after boot rather than at it.
 *
 * Configuration is parsed once, validated against a declared schema, and passed
 * downward as a value. Secrets are resolved through the kernel's `SecretsPort`,
 * so the store behind them is a binding decision and this package needs no
 * cloud SDK.
 */

export {
  knownVariables,
  loadConfig,
  redactConfig,
  unrecognisedVariables,
  variableFor,
} from './loader.js';
export type { EnvSource, LoadConfigOptions } from './loader.js';

export { ENV_MAPPING, SECRET_PREFIX, SENSITIVE_PATHS, platformConfigSchema } from './schema.js';
export type { AwsConfig, ObservabilityConfig, PlatformConfig, SecurityConfig } from './schema.js';

export { isSecretReference, resolveSecrets, secretRefOf } from './secrets.js';
export type { ResolvedSecrets } from './secrets.js';
