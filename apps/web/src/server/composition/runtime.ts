import { loadConfig, unrecognisedVariables } from '@cloudpilot/config';
import type { CloudPilotError } from '@cloudpilot/shared';

import { createContainer, type Container, type DataSource } from './container.js';

/**
 * The process-wide container.
 *
 * Built once, on first use, and reused. Rebuilding per request would re-register
 * the plugin, discard the result cache and re-parse the prompt on every page
 * load — and would make the cache useless, which is the one thing standing
 * between a dashboard refresh and a Cost Explorer bill.
 *
 * The promise itself is memoised rather than the result, so concurrent first
 * requests share one construction instead of racing to build several.
 */
let pending: Promise<Container> | undefined;

/**
 * Variables this composition root reads directly.
 *
 * They select which adapters to build, which is decided *before* a
 * `PlatformConfig` exists, so they cannot be fields on it. Declared here so the
 * unknown-variable warning does not fire on configuration that is working —
 * `CLOUDPILOT_DATA_SOURCE` is set by Terraform in every environment, and a
 * warning about it on every cold start would teach operators to ignore the one
 * message that catches a real typo.
 */
const HOST_VARIABLES = [
  'CLOUDPILOT_DATA_SOURCE',
  'CLOUDPILOT_DEV_ROLES',
  'CLOUDPILOT_DEV_FAIL_DAYS',
] as const;

export async function getContainer(): Promise<Container> {
  pending ??= build();
  return await pending;
}

/** Test seam: drops the memoised container so a test can rebuild with new configuration. */
export function resetContainer(): void {
  pending = undefined;
}

async function build(): Promise<Container> {
  // The only environment read in the application, and the only one an ESLint
  // rule permits. Everything below receives a validated value object.
  const env = process.env;

  const config = loadConfig({
    env,
    overrides: {
      // A local run is permitted to be permissive; `loadConfig` refuses this
      // combination under NODE_ENV=production regardless of what is passed, so
      // there is no way to carry it into a deployment.
      ...(env['NODE_ENV'] === 'production' ? {} : { 'security.allowInsecureLocalAuth': true }),
    },
  });

  if (!config.ok) throw asStartupFailure(config.error);

  // A typo in a deployment variable is otherwise completely silent: the value is
  // ignored, the default applies, and nothing says why the setting had no effect.
  for (const variable of unrecognisedVariables(env, HOST_VARIABLES)) {
    console.warn(`Warning: ${variable} is not a variable CloudPilot reads`);
  }

  const source: DataSource = env['CLOUDPILOT_DATA_SOURCE'] === 'aws' ? 'aws' : 'sample';

  const container = await createContainer({
    config: config.value,
    source,
    // Offline unless a live source was explicitly asked for. The default path
    // needs no AWS account, no network and no Bedrock.
    offlineSummary: source !== 'aws',
    ...(config.value.security.allowInsecureLocalAuth ? { dev: devOverrides(env) } : {}),
  });

  if (!container.ok) throw asStartupFailure(container.error);

  container.value.logger.info('Web application ready', {
    source,
    nodeEnv: config.value.nodeEnv,
  });

  return container.value;
}

/**
 * Startup failures are thrown, not returned.
 *
 * A process that cannot build its container has nothing to serve, and a
 * `Result` at this level would only be unwrapped and thrown one frame later.
 */
function asStartupFailure(error: CloudPilotError): Error {
  const issues = error.context['issues'];
  const detail = Array.isArray(issues) ? `\n  - ${issues.join('\n  - ')}` : '';

  return new Error(`${error.message}${detail}`, { cause: error });
}

/**
 * Development-only state overrides.
 *
 * Read only when configuration already permits insecure local authentication,
 * which `loadConfig` refuses under `NODE_ENV=production`. They exist so the
 * visual suite can photograph a restricted dashboard and a failed widget against
 * the real request path rather than against a mock.
 */
function devOverrides(env: NodeJS.ProcessEnv): {
  readonly roles?: readonly string[];
  readonly failForDays?: number;
} {
  const roles = env['CLOUDPILOT_DEV_ROLES'];
  const failForDays = env['CLOUDPILOT_DEV_FAIL_DAYS'];
  const parsedDays = failForDays === undefined ? Number.NaN : Number.parseInt(failForDays, 10);

  return {
    ...(roles === undefined ? {} : { roles: roles.split(',').map((role) => role.trim()) }),
    ...(Number.isNaN(parsedDays) ? {} : { failForDays: parsedDays }),
  };
}
