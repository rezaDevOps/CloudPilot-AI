import { loadConfig } from '@cloudpilot/config';
import { createCliRunner } from '@cloudpilot/transport';
import type { JsonValue } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import { createContainer, type ContainerOptions } from './container.js';

/**
 * Composition-root wiring.
 *
 * Covers the paths the offline vertical-slice tests never reach: the AWS
 * bindings and the production security posture. Constructing an AWS client is
 * safe here because the SDK resolves credentials lazily, at send time — nothing
 * in these tests touches a network.
 *
 * Configuration is built through the real loader with an injected environment,
 * so these tests exercise the same validation a deployment does and never
 * mutate `process.env`.
 */

function options(
  overrides: Readonly<Record<string, JsonValue>> = {},
  container: Partial<ContainerOptions> = {},
): ContainerOptions {
  const config = loadConfig({
    env: {},
    overrides: { 'security.allowInsecureLocalAuth': true, ...overrides },
  });

  if (!config.ok) throw new Error(`configuration failed: ${config.error.message}`);

  return {
    source: 'sample',
    config: config.value,
    offlineSummary: true,
    verbose: false,
    ...container,
  };
}

describe('AWS bindings', () => {
  it('wires the live cost gateway without contacting AWS', async () => {
    const container = await createContainer(options({}, { source: 'aws' }));

    expect(container.ok).toBe(true);
    expect(container.ok && container.value.registry.size).toBe(2);
  });

  it('wires the Bedrock adapter when not running offline', async () => {
    const container = await createContainer(options({}, { offlineSummary: false }));
    expect(container.ok).toBe(true);
  });

  it('refuses to start when no model is configured for the prompt alias', async () => {
    // Better a configuration error at wiring time than an opaque provider
    // rejection naming a model the operator never chose.
    const container = await createContainer(
      options({ models: { fast: 'anthropic.claude-haiku-4-5' } }, { offlineSummary: false }),
    );

    expect(container.ok).toBe(false);
    expect(!container.ok && container.error.code).toBe('CONFIGURATION');
    expect(!container.ok && container.error.context).toMatchObject({ alias: 'reasoning' });
  });
});

describe('telemetry destinations', () => {
  it('never writes an EMF document to stdout, which is the report', async () => {
    // `cloudpilot report:weekly > report.md` must produce Markdown. EMF
    // defaults to stdout — right for a scraped container, wrong here — so the
    // composition root redirects it.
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
      const container = await createContainer(options({ 'observability.metricsEnabled': true }));
      if (!container.ok) throw new Error('container failed');

      const run = createCliRunner({
        registry: container.value.registry,
        dispatcher: container.value.dispatcher,
        principal: container.value.principal,
      });

      await run({ command: 'report:weekly', argv: [] });
    } finally {
      process.stdout.write = originalOut;
      process.stderr.write = originalErr;
    }

    expect(stderr.join('')).toContain('"operation.succeeded"');
    expect(stdout.join('')).not.toContain('_aws');
  });
});

describe('security posture', () => {
  it('denies by default in production', async () => {
    // The credential-adjacent default that matters most: an unconfigured
    // production deployment must refuse rather than run wide open. The loader
    // refuses the insecure flag outright in production, so the container can
    // only ever see the deny posture there.
    const container = await createContainer(
      options({ nodeEnv: 'production', 'security.allowInsecureLocalAuth': false }),
    );
    if (!container.ok) throw new Error('container failed');

    const run = createCliRunner({
      registry: container.value.registry,
      dispatcher: container.value.dispatcher,
      principal: container.value.principal,
    });

    const result = await run({ command: 'report:weekly', argv: [] });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Not authorized');
  });

  it('is permissive for a local operator run', async () => {
    const container = await createContainer(options({ nodeEnv: 'development' }));
    if (!container.ok) throw new Error('container failed');

    const run = createCliRunner({
      registry: container.value.registry,
      dispatcher: container.value.dispatcher,
      principal: container.value.principal,
    });

    expect((await run({ command: 'report:weekly', argv: [] })).exitCode).toBe(0);
  });
});
