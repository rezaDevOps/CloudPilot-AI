import { describe, expect, it } from 'vitest';

import { SemVer } from './semver.js';

function v(value: string): SemVer {
  const result = SemVer.parse(value);
  if (!result.ok) throw new Error(`fixture is invalid: ${value}`);
  return result.value;
}

describe('SemVer.parse', () => {
  it('parses a stable release', () => {
    const version = v('1.2.3');
    expect([version.major, version.minor, version.patch]).toEqual([1, 2, 3]);
    expect(version.isPrerelease).toBe(false);
  });

  it('parses a prerelease', () => {
    const version = v('1.0.0-alpha.1');
    expect(version.isPrerelease).toBe(true);
    expect(version.toString()).toBe('1.0.0-alpha.1');
  });

  it('retains build metadata in the string form', () => {
    expect(v('1.0.0+20260805').toString()).toBe('1.0.0+20260805');
  });

  it.each([
    ['1.2', 'missing patch'],
    ['1.2.3.4', 'too many segments'],
    ['v1.2.3', 'leading v'],
    ['01.2.3', 'leading zero'],
    ['1.2.3-', 'empty prerelease'],
    ['', 'empty'],
    ['latest', 'non-numeric'],
  ])('rejects %s (%s)', (value) => {
    expect(SemVer.parse(value).ok).toBe(false);
  });
});

describe('SemVer precedence', () => {
  it('orders by major, then minor, then patch', () => {
    expect(v('2.0.0').compare(v('1.9.9'))).toBe(1);
    expect(v('1.2.0').compare(v('1.1.9'))).toBe(1);
    expect(v('1.1.2').compare(v('1.1.1'))).toBe(1);
    expect(v('1.1.1').compare(v('1.1.1'))).toBe(0);
  });

  it('compares numerically, not lexically', () => {
    // The bug this class exists to prevent: '0.10.0' < '0.9.0' as strings.
    expect(v('0.10.0').greaterThan(v('0.9.0'))).toBe(true);
    expect('0.10.0' > '0.9.0').toBe(false);
  });

  it('ranks a prerelease below its release', () => {
    expect(v('1.0.0-alpha').lessThan(v('1.0.0'))).toBe(true);
    expect(v('1.0.0').greaterThan(v('1.0.0-rc.1'))).toBe(true);
  });

  it('follows the specification example ordering', () => {
    const ordered = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
    ].map(v);

    for (let i = 1; i < ordered.length; i += 1) {
      const lower = ordered[i - 1];
      const higher = ordered[i];
      expect(lower && higher && lower.lessThan(higher)).toBe(true);
    }
  });

  it('ranks numeric prerelease identifiers below alphanumeric ones', () => {
    expect(v('1.0.0-1').lessThan(v('1.0.0-alpha'))).toBe(true);
  });

  it('ranks a longer identifier set higher when prefixes match', () => {
    expect(v('1.0.0-alpha').lessThan(v('1.0.0-alpha.1'))).toBe(true);
  });

  it('ignores build metadata when comparing, per the specification', () => {
    expect(v('1.0.0+build1').equals(v('1.0.0+build2'))).toBe(true);
  });

  it('sorts a list correctly', () => {
    const sorted = ['1.10.0', '1.2.0', '2.0.0-rc.1', '2.0.0', '1.2.0-beta']
      .map(v)
      .sort((a, b) => a.compare(b))
      .map((s) => s.toString());

    expect(sorted).toEqual(['1.2.0-beta', '1.2.0', '1.10.0', '2.0.0-rc.1', '2.0.0']);
  });
});

describe('SemVer.satisfiesMinimum', () => {
  it('accepts an equal or newer version', () => {
    expect(v('1.2.3').satisfiesMinimum(v('1.2.3'))).toBe(true);
    expect(v('1.3.0').satisfiesMinimum(v('1.2.3'))).toBe(true);
  });

  it('rejects an older version, which is how a plugin fails fast at boot', () => {
    expect(v('1.2.2').satisfiesMinimum(v('1.2.3'))).toBe(false);
  });

  it('rejects a prerelease of the required version', () => {
    expect(v('1.2.3-rc.1').satisfiesMinimum(v('1.2.3'))).toBe(false);
  });
});

describe('SemVer.isCompatibleWith', () => {
  it('treats differing majors as incompatible', () => {
    expect(v('2.0.0').isCompatibleWith(v('1.0.0'))).toBe(false);
  });

  it('treats differing minors as compatible at or above 1.0.0', () => {
    expect(v('1.2.0').isCompatibleWith(v('1.5.0'))).toBe(true);
  });

  it('treats differing minors as INCOMPATIBLE below 1.0.0', () => {
    // While the platform is at 0.x a minor bump is a breaking change, so
    // 0.1.0 and 0.2.0 must not be treated as substitutable.
    expect(v('0.1.0').isCompatibleWith(v('0.2.0'))).toBe(false);
    expect(v('0.1.0').isCompatibleWith(v('0.1.9'))).toBe(true);
  });
});
