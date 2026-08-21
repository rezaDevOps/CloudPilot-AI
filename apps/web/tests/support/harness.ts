import { loadConfig } from '@cloudpilot/config';
import type { Principal } from '@cloudpilot/kernel';
import type { JsonValue } from '@cloudpilot/types';

import { createContainer, type Container } from '../../src/server/composition/container.js';

/**
 * A container built exactly as the running application builds one.
 *
 * The real config loader, the real plugin, the real dispatcher, the real sample
 * gateway. Only the environment is injected, so a test never depends on the
 * machine it runs on — and nothing here is a mock, which is what makes these
 * tests evidence about the product rather than about the fixtures.
 */
export async function harness(
  overrides: Readonly<Record<string, JsonValue>> = {},
): Promise<Container> {
  const config = loadConfig({
    env: {},
    overrides: { 'security.allowInsecureLocalAuth': true, ...overrides },
  });

  if (!config.ok) throw new Error(`configuration failed: ${config.error.message}`);

  const container = await createContainer({
    config: config.value,
    source: 'sample',
    offlineSummary: true,
  });

  if (!container.ok) throw new Error(`container failed: ${container.error.message}`);
  return container.value;
}

export const OPERATOR: Principal = { id: 'op', type: 'user', roles: ['operator'] };

/** Sees the figures but not the narrative — the unauthorized-widget case. */
export const COST_READER: Principal = { id: 'reader', type: 'user', roles: ['cost-reader'] };

export const NO_ROLES: Principal = { id: 'nobody', type: 'user', roles: [] };
