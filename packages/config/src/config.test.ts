import { InMemorySecrets, type SecretsPort } from '@cloudpilot/kernel';
import { ConfigurationError, err } from '@cloudpilot/shared';
import type { SecretRef } from '@cloudpilot/kernel';
import { describe, expect, it } from 'vitest';

import {
  knownVariables,
  loadConfig,
  redactConfig,
  unrecognisedVariables,
  variableFor,
} from './loader.js';
import { isSecretReference, resolveSecrets, secretRefOf } from './secrets.js';

describe('defaults', () => {
  it('loads a complete configuration from an empty environment', () => {
    // The case a fresh container hits. Nested defaults must compose from the
    // root down, or a deployment with no variables set fails to start.
    const config = loadConfig({ env: {} });

    expect(config.ok).toBe(true);
    if (!config.ok) return;

    expect(config.value.aws.region).toBe('us-east-1');
    expect(config.value.observability.logLevel).toBe('info');
    expect(config.value.models['reasoning']).toBe('anthropic.claude-sonnet-4');
    expect(config.value.security.allowInsecureLocalAuth).toBe(false);
  });

  it('defaults to a deny posture', () => {
    const config = loadConfig({ env: {} });
    expect(config.ok && config.value.security.allowInsecureLocalAuth).toBe(false);
  });

  it('defaults metrics off, since nothing consumes EMF outside AWS', () => {
    const config = loadConfig({ env: {} });
    expect(config.ok && config.value.observability.metricsEnabled).toBe(false);
  });
});

describe('environment reading', () => {
  it('reads a declared variable', () => {
    const config = loadConfig({ env: { AWS_REGION: 'eu-west-1' } });
    expect(config.ok && config.value.aws.region).toBe('eu-west-1');
  });

  it('coerces a numeric variable against its declared type', () => {
    const config = loadConfig({ env: { CLOUDPILOT_MAX_REQUESTS: '50' } });
    expect(config.ok && config.value.aws.maxRequestsPerOperation).toBe(50);
  });

  it('coerces booleans', () => {
    const config = loadConfig({ env: { CLOUDPILOT_METRICS_ENABLED: 'true' } });
    expect(config.ok && config.value.observability.metricsEnabled).toBe(true);
  });

  it('ignores an empty variable rather than treating it as a value', () => {
    // An unset variable in a shell script often arrives as an empty string.
    const config = loadConfig({ env: { AWS_REGION: '' } });
    expect(config.ok && config.value.aws.region).toBe('us-east-1');
  });

  it('does not mangle a region into a number', () => {
    const config = loadConfig({ env: { AWS_REGION: 'us-east-1' } });
    expect(config.ok && config.value.aws.region).toBe('us-east-1');
  });

  it('maps model aliases from the environment', () => {
    const config = loadConfig({ env: { CLOUDPILOT_MODEL_REASONING: 'some.other.model' } });
    expect(config.ok && config.value.models['reasoning']).toBe('some.other.model');
  });
});

describe('validation', () => {
  it('rejects an unknown log level', () => {
    expect(loadConfig({ env: { CLOUDPILOT_LOG_LEVEL: 'chatty' } }).ok).toBe(false);
  });

  it('rejects a non-numeric request budget', () => {
    expect(loadConfig({ env: { CLOUDPILOT_MAX_REQUESTS: 'lots' } }).ok).toBe(false);
  });

  it('rejects a negative request budget', () => {
    expect(loadConfig({ env: { CLOUDPILOT_MAX_REQUESTS: '-5' } }).ok).toBe(false);
  });

  it('names the offending environment variable, not just the config path', () => {
    // The difference between an actionable error and a puzzle.
    const config = loadConfig({ env: { CLOUDPILOT_LOG_LEVEL: 'chatty' } });
    const issues = config.ok ? [] : (config.error.context['issues'] as string[]);

    expect(issues.join(' ')).toContain('CLOUDPILOT_LOG_LEVEL');
    expect(issues.join(' ')).toContain('observability.logLevel');
  });

  it('reports every problem at once, not one per restart', () => {
    const config = loadConfig({
      env: { CLOUDPILOT_LOG_LEVEL: 'chatty', CLOUDPILOT_MAX_REQUESTS: 'lots' },
    });

    const issues = config.ok ? [] : (config.error.context['issues'] as string[]);
    expect(issues.length).toBeGreaterThanOrEqual(2);
  });

  it('returns a ConfigurationError', () => {
    const config = loadConfig({ env: { CLOUDPILOT_LOG_LEVEL: 'chatty' } });
    expect(!config.ok && config.error).toBeInstanceOf(ConfigurationError);
  });
});

describe('production safety', () => {
  it('refuses to disable authorization in production', () => {
    // One environment variable must never be able to turn enforcement off on a
    // deployed service.
    const config = loadConfig({
      env: { NODE_ENV: 'production', CLOUDPILOT_ALLOW_INSECURE_LOCAL_AUTH: 'true' },
    });

    expect(config.ok).toBe(false);
    expect(!config.ok && config.error.message).toMatch(/production/i);
  });

  it('refuses the same combination supplied as an override', () => {
    // A CLI flag must not be a way around it either.
    const config = loadConfig({
      env: { NODE_ENV: 'production' },
      overrides: { 'security.allowInsecureLocalAuth': true },
    });

    expect(config.ok).toBe(false);
  });

  it('permits it outside production', () => {
    const config = loadConfig({
      env: { NODE_ENV: 'development', CLOUDPILOT_ALLOW_INSECURE_LOCAL_AUTH: 'true' },
    });

    expect(config.ok && config.value.security.allowInsecureLocalAuth).toBe(true);
  });
});

describe('overrides', () => {
  it('applies an override over the environment', () => {
    const config = loadConfig({
      env: { AWS_REGION: 'us-east-1' },
      overrides: { 'aws.region': 'ap-southeast-2' },
    });

    expect(config.ok && config.value.aws.region).toBe('ap-southeast-2');
  });

  it('validates an override like any other value', () => {
    expect(loadConfig({ overrides: { 'aws.maxRequestsPerOperation': -1 } }).ok).toBe(false);
  });
});

describe('diagnostics', () => {
  it('reports a variable that looks intended for CloudPilot but is not read', () => {
    // A typo in a deployment variable is otherwise completely silent.
    const unknown = unrecognisedVariables({
      CLOUDPILOT_LOG_LEVL: 'debug',
      CLOUDPILOT_LOG_LEVEL: 'debug',
      PATH: '/usr/bin',
    });

    expect(unknown).toEqual(['CLOUDPILOT_LOG_LEVL']);
  });

  it('accepts a variable the host declares it reads itself', () => {
    // A composition root chooses its adapters before a config object exists, so
    // those variables are read without being config fields. Warning about them
    // would fire on working deployments — and a warning that cries wolf is one
    // operators stop reading, which loses the typo above.
    const unknown = unrecognisedVariables(
      { CLOUDPILOT_DATA_SOURCE: 'aws', CLOUDPILOT_DATA_SORCE: 'aws' },
      ['CLOUDPILOT_DATA_SOURCE'],
    );

    expect(unknown).toEqual(['CLOUDPILOT_DATA_SORCE']);
  });

  it('enumerates every variable the platform understands', () => {
    const variables = knownVariables().map((entry) => entry.variable);

    expect(variables).toContain('AWS_REGION');
    expect(variables).toContain('CLOUDPILOT_LOG_LEVEL');
    expect(variables).toEqual([...variables].sort());
  });

  it('maps a config path back to its variable', () => {
    expect(variableFor('aws.region')).toBe('AWS_REGION');
    expect(variableFor('nothing.here')).toBeUndefined();
  });
});

describe('redaction', () => {
  it('redacts paths declared sensitive', () => {
    // Driven by a declared list rather than by inspecting values, so a new
    // credential-bearing field is protected by adding one entry.
    const config = loadConfig({ env: {} });
    if (!config.ok) throw new Error('config failed');

    const redacted = redactConfig(config.value);

    expect(redacted['models']).toBe('[REDACTED]');
    expect(redacted['aws']).toMatchObject({ region: 'us-east-1' });
  });

  it('produces a JSON-safe object', () => {
    const config = loadConfig({ env: {} });
    if (!config.ok) throw new Error('config failed');

    expect(() => JSON.stringify(redactConfig(config.value))).not.toThrow();
  });
});

describe('secret references', () => {
  it('identifies a secret reference', () => {
    expect(isSecretReference('secret://db/password')).toBe(true);
    expect(isSecretReference('plain-value')).toBe(false);
    expect(isSecretReference(42)).toBe(false);
  });

  it('strips the scheme', () => {
    expect(secretRefOf('secret://db/password')).toBe('db/password');
  });

  it('resolves a reference through the secrets port', async () => {
    const secrets = new InMemorySecrets({ 'db/password': 'hunter2' });

    const resolved = await resolveSecrets({ db: { password: 'secret://db/password' } }, secrets);

    expect(resolved.ok && resolved.value.get('db.password')).toBe('hunter2');
  });

  it('records which paths were resolved, never the values', async () => {
    const secrets = new InMemorySecrets({ 'db/password': 'hunter2' });

    const resolved = await resolveSecrets({ db: { password: 'secret://db/password' } }, secrets);

    expect(resolved.ok && resolved.value.paths).toEqual(['db.password']);
    expect(JSON.stringify(resolved.ok ? resolved.value.paths : [])).not.toContain('hunter2');
  });

  it('resolves references inside arrays', async () => {
    const secrets = new InMemorySecrets({ a: 'first', b: 'second' });

    const resolved = await resolveSecrets({ keys: ['secret://a', 'plain', 'secret://b'] }, secrets);

    expect(resolved.ok && resolved.value.paths).toEqual(['keys[0]', 'keys[2]']);
  });

  it('leaves plain values alone', async () => {
    const resolved = await resolveSecrets(
      { region: 'us-east-1', nested: { count: 7 } },
      new InMemorySecrets(),
    );

    expect(resolved.ok && resolved.value.paths).toEqual([]);
  });

  it('fails at boot on an unresolvable reference', async () => {
    // A service that starts without a credential it declared fails later, on a
    // request path, where the cause is far harder to see.
    const resolved = await resolveSecrets(
      { db: { password: 'secret://missing' } },
      new InMemorySecrets(),
    );

    expect(resolved.ok).toBe(false);
    expect(!resolved.ok && resolved.error.context).toMatchObject({
      path: 'db.password',
      reference: 'missing',
    });
  });

  it('never places a secret value in the failure context', async () => {
    const failing: SecretsPort = {
      get: (ref: SecretRef) => Promise.resolve(err(new ConfigurationError(`cannot read ${ref}`))),
      invalidate: () => Promise.resolve({ ok: true, value: undefined }),
    };

    const resolved = await resolveSecrets({ token: 'secret://api-token' }, failing);

    expect(JSON.stringify(resolved.ok ? {} : resolved.error.context)).not.toContain('hunter2');
  });
});

describe('deployment resources', () => {
  it('defaults to none, so an offline run binds in-memory adapters', () => {
    // The property that lets one build run locally and deployed: absent means
    // the port keeps its in-memory binding rather than failing to start.
    const config = loadConfig({ env: {} });

    expect(config.ok && config.value.resources).toEqual({});
  });

  it('reads the table, bucket and log group a deployment provides', () => {
    const config = loadConfig({
      env: {
        CLOUDPILOT_CACHE_TABLE: 'cloudpilot-staging-cache',
        CLOUDPILOT_REPORTS_BUCKET: 'cloudpilot-staging-reports-123',
        CLOUDPILOT_AUDIT_LOG_GROUP: '/cloudpilot/staging/audit',
      },
    });

    expect(config.ok && config.value.resources).toEqual({
      cacheTable: 'cloudpilot-staging-cache',
      reportsBucket: 'cloudpilot-staging-reports-123',
      auditLogGroup: '/cloudpilot/staging/audit',
    });
  });

  it('rejects an empty resource name rather than binding to nothing', () => {
    // An empty string would produce an adapter pointed at a table called "",
    // which fails at the first request rather than at startup.
    expect(loadConfig({ overrides: { 'resources.cacheTable': '' } }).ok).toBe(false);
  });

  it('carries names, never ARNs or credentials', () => {
    // The SDK resolves identity from the execution role; a name is all an
    // adapter needs, and an ARN in configuration invites one in code.
    const config = loadConfig({ env: { CLOUDPILOT_CACHE_TABLE: 'cloudpilot-staging-cache' } });

    expect(config.ok && JSON.stringify(config.value.resources)).not.toMatch(/arn:aws|AKIA/);
  });
});
