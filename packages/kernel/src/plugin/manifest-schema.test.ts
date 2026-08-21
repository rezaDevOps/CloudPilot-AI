import { SemVer, ok } from '@cloudpilot/shared';
import type { PluginId } from '@cloudpilot/types';
import { describe, expect, it } from 'vitest';

import { STORAGE_PORT } from '../ports/data.js';
import { CACHE_PORT } from '../ports/data.js';
import {
  asPluginId,
  checkPlatformCompatibility,
  parseManifestVersions,
  validateManifest,
} from './manifest-schema.js';

const version = (value: string): SemVer => {
  const parsed = SemVer.parse(value);
  if (!parsed.ok) throw new Error(`bad fixture: ${value}`);
  return parsed.value;
};

function validCandidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'finops',
    name: 'FinOps',
    version: version('1.0.0'),
    description: 'AWS cost analysis and reporting',
    author: { name: 'CloudPilot', email: 'team@example.com' },
    license: 'Apache-2.0',
    minimumPlatformVersion: version('0.1.0'),
    requiredPorts: [STORAGE_PORT],
    optionalPorts: [CACHE_PORT],
    permissions: [
      {
        action: 'aws:ce:GetCostAndUsage',
        reason: 'Reads daily cost data to build the weekly report',
      },
    ],
    capabilities: [
      { id: 'finops.weekly-cost-report', kind: 'report', summary: 'Weekly AWS spend summary' },
    ],
    transports: ['rest', 'cli'],
    register: () => Promise.resolve(ok({})),
    ...overrides,
  };
}

describe('validateManifest', () => {
  it('accepts a well-formed manifest', () => {
    expect(validateManifest(validCandidate()).ok).toBe(true);
  });

  it('accepts versions given as strings, as a JSON manifest would supply them', () => {
    const candidate = validCandidate({ version: '2.1.0', minimumPlatformVersion: '0.1.0' });
    expect(validateManifest(candidate).ok).toBe(true);
  });

  it('rejects a non-object', () => {
    expect(validateManifest(null).ok).toBe(false);
    expect(validateManifest('a string').ok).toBe(false);
  });

  it('rejects a manifest with no register function', () => {
    const result = validateManifest(validCandidate({ register: undefined }));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.context['issues']).toContain(
      'register: register() is required',
    );
  });

  it('rejects a lifecycle hook that is not a function', () => {
    const result = validateManifest(validCandidate({ onStart: 'not a function' }));
    expect(result.ok).toBe(false);
  });

  it.each([
    ['FinOps', 'uppercase'],
    ['1finops', 'leading digit'],
    ['fin ops', 'space'],
    ['fin_ops', 'underscore'],
    ['', 'empty'],
  ])('rejects the plugin id %s (%s)', (id) => {
    expect(validateManifest(validCandidate({ id })).ok).toBe(false);
  });

  it.each([['finops'], ['fin-ops'], ['finops.cost'], ['a1.b2-c3']])(
    'accepts the plugin id %s',
    (id) => {
      expect(validateManifest(validCandidate({ id })).ok).toBe(true);
    },
  );

  it('rejects a permission with no namespaced action', () => {
    const result = validateManifest(
      validCandidate({
        permissions: [{ action: 'readstuff', reason: 'A sufficiently long explanation' }],
      }),
    );
    expect(result.ok).toBe(false);
  });

  it('rejects a permission whose reason is too short to be a real justification', () => {
    // `reason` exists so a permission diff is reviewable; "why" is placeholder,
    // not an explanation.
    const result = validateManifest(
      validCandidate({ permissions: [{ action: 'aws:ce:Get', reason: 'why' }] }),
    );
    expect(result.ok).toBe(false);
  });

  it('rejects a port declared both required and optional', () => {
    const result = validateManifest(
      validCandidate({ requiredPorts: [STORAGE_PORT], optionalPorts: [STORAGE_PORT] }),
    );

    expect(result.ok).toBe(false);
    const issues = result.ok ? [] : (result.error.context['issues'] as string[]);
    expect(issues.join(' ')).toMatch(/data\.storage/);
  });

  it('rejects duplicate capability ids', () => {
    const result = validateManifest(
      validCandidate({
        capabilities: [
          { id: 'dup', kind: 'report', summary: 'first' },
          { id: 'dup', kind: 'report', summary: 'second' },
        ],
      }),
    );
    expect(result.ok).toBe(false);
  });

  it('rejects an empty transport list, since an unreachable plugin is a mistake', () => {
    expect(validateManifest(validCandidate({ transports: [] })).ok).toBe(false);
  });

  it('rejects an unknown transport', () => {
    expect(validateManifest(validCandidate({ transports: ['carrier-pigeon'] })).ok).toBe(false);
  });

  it('reports every problem at once rather than only the first', () => {
    const result = validateManifest(
      validCandidate({ id: 'BAD', transports: [], register: undefined }),
    );

    expect(result.ok).toBe(false);
    const issues = result.ok ? [] : (result.error.context['issues'] as string[]);
    expect(issues.length).toBeGreaterThanOrEqual(3);
  });
});

describe('checkPlatformCompatibility', () => {
  const manifest = { id: 'finops' as PluginId, minimumPlatformVersion: version('1.2.0') };

  it('accepts an equal platform version', () => {
    expect(checkPlatformCompatibility(manifest, version('1.2.0')).ok).toBe(true);
  });

  it('accepts a newer platform version', () => {
    expect(checkPlatformCompatibility(manifest, version('1.5.0')).ok).toBe(true);
  });

  it('rejects an older platform, failing at boot rather than obscurely later', () => {
    const result = checkPlatformCompatibility(manifest, version('1.1.9'));

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.context).toMatchObject({
      plugin: 'finops',
      required: '1.2.0',
      actual: '1.1.9',
    });
  });

  it('compares numerically, not lexically', () => {
    const needs010 = { id: 'x' as PluginId, minimumPlatformVersion: version('0.10.0') };
    expect(checkPlatformCompatibility(needs010, version('0.9.0')).ok).toBe(false);
  });
});

describe('parseManifestVersions', () => {
  it('parses both versions', () => {
    const result = parseManifestVersions('1.2.3', '0.1.0');
    expect(result.ok && result.value.version.toString()).toBe('1.2.3');
  });

  it('fails on a malformed plugin version', () => {
    expect(parseManifestVersions('not-a-version', '0.1.0').ok).toBe(false);
  });

  it('fails on a malformed platform version', () => {
    expect(parseManifestVersions('1.0.0', 'latest').ok).toBe(false);
  });
});

describe('asPluginId', () => {
  it('brands a valid id', () => {
    expect(asPluginId('finops').ok).toBe(true);
  });

  it('rejects an invalid id', () => {
    expect(asPluginId('Not Valid').ok).toBe(false);
  });
});
