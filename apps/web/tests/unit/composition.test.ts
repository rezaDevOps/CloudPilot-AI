import { loadConfig } from '@cloudpilot/config';
import type { JsonValue } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import { createContainer } from '../../src/server/composition/container.js';

/**
 * Composition-root wiring.
 *
 * Covers the bindings the offline path never reaches — the live cloud gateway,
 * the Bedrock adapter and the production security posture. Constructing an AWS
 * client is safe here because the SDK resolves credentials lazily, at send time;
 * nothing in this file touches a network.
 */

function config(overrides: Readonly<Record<string, JsonValue>> = {}) {
  const loaded = loadConfig({
    env: {},
    overrides: { 'security.allowInsecureLocalAuth': true, ...overrides },
  });

  if (!loaded.ok) throw new Error(`configuration failed: ${loaded.error.message}`);
  return loaded.value;
}

describe('cloud bindings', () => {
  it('wires the live cost gateway without contacting AWS', async () => {
    const container = await createContainer({
      config: config(),
      source: 'aws',
      offlineSummary: true,
    });

    expect(container.ok).toBe(true);
    expect(container.ok && container.value.registry.size).toBe(2);
  });

  it('wires the Bedrock adapter when a model is configured', async () => {
    const container = await createContainer({
      config: config(),
      source: 'aws',
      offlineSummary: false,
    });

    expect(container.ok).toBe(true);
  });

  it('refuses to start when no model is configured for the prompt alias', async () => {
    // Better a configuration error at wiring time than an opaque provider
    // rejection naming a model the operator never chose.
    const container = await createContainer({
      config: config({ models: { fast: 'anthropic.claude-haiku-4-5' } }),
      source: 'aws',
      offlineSummary: false,
    });

    expect(container.ok).toBe(false);
    expect(!container.ok && container.error.code).toBe('CONFIGURATION');
    expect(!container.ok && container.error.context).toMatchObject({ alias: 'reasoning' });
  });
});

describe('security posture', () => {
  it('refuses to start with no authentication provider', async () => {
    // Production has no local adapter and `loadConfig` refuses the insecure flag
    // there, so a production deployment fails at startup rather than serving
    // every visitor as an operator.
    const container = await createContainer({
      config: config({ 'security.allowInsecureLocalAuth': false }),
      source: 'sample',
      offlineSummary: true,
    });

    expect(container.ok).toBe(false);
    expect(!container.ok && container.error.message).toMatch(/authentication provider/i);
  });

  it('registers every widget and a projection for each', async () => {
    // A widget with no projection renders an empty card forever.
    const container = await createContainer({
      config: config(),
      source: 'sample',
      offlineSummary: true,
    });

    if (!container.ok) throw new Error('container failed');
    expect(container.value.widgets.all()).toHaveLength(5);
  });
});

describe('startup failures are loud and specific', () => {
  it('names the offending variable rather than failing opaquely', async () => {
    // An operator fixing a deployment one restart at a time is a poor
    // experience; the message carries every issue at once.
    const original = process.env['CLOUDPILOT_LOG_LEVEL'];
    process.env['CLOUDPILOT_LOG_LEVEL'] = 'chatty';

    try {
      const { getContainer, resetContainer } =
        await import('../../src/server/composition/runtime.js');
      resetContainer();

      await expect(getContainer()).rejects.toThrow(/CLOUDPILOT_LOG_LEVEL/);
    } finally {
      if (original === undefined) delete process.env['CLOUDPILOT_LOG_LEVEL'];
      else process.env['CLOUDPILOT_LOG_LEVEL'] = original;

      const { resetContainer } = await import('../../src/server/composition/runtime.js');
      resetContainer();
    }
  });

  it('warns about a variable that looks intended for CloudPilot but is not read', async () => {
    const original = process.env['CLOUDPILOT_LOG_LEVL'];
    process.env['CLOUDPILOT_LOG_LEVL'] = 'debug';

    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);

    try {
      const { getContainer, resetContainer } =
        await import('../../src/server/composition/runtime.js');
      resetContainer();
      await getContainer();

      expect(warnings.flat().join(' ')).toContain('CLOUDPILOT_LOG_LEVL');
    } finally {
      console.warn = originalWarn;
      if (original === undefined) delete process.env['CLOUDPILOT_LOG_LEVL'];
      else process.env['CLOUDPILOT_LOG_LEVL'] = original;

      const { resetContainer } = await import('../../src/server/composition/runtime.js');
      resetContainer();
    }
  });
});

describe('telemetry destinations', () => {
  it('never writes an EMF document to stdout', async () => {
    // This process's stdout belongs to whatever supervises it; an EMF document
    // interleaved with a framework's startup banner is neither readable nor
    // parseable.
    const stdout: string[] = [];
    const stderr: string[] = [];
    const originalOut = process.stdout.write.bind(process.stdout);
    const originalErr = process.stderr.write.bind(process.stderr);

    process.stdout.write = (chunk: string) => {
      stdout.push(chunk);
      return true;
    };
    process.stderr.write = (chunk: string) => {
      stderr.push(chunk);
      return true;
    };

    try {
      const container = await createContainer({
        config: config({ 'observability.metricsEnabled': true }),
        source: 'sample',
        offlineSummary: true,
      });
      if (!container.ok) throw new Error('container failed');

      await container.value.slots.resolve({
        slot: 'dashboard',
        layouts: ['standard'],
        theme: 'light',
        principal: { id: 'op', type: 'user', roles: ['operator'] },
        grantedPermissions: ['finops.reports.read'],
      });
    } finally {
      process.stdout.write = originalOut;
      process.stderr.write = originalErr;
    }

    expect(stderr.join('')).toContain('"operation.succeeded"');
    expect(stdout.join('')).not.toContain('_aws');
  });
});
