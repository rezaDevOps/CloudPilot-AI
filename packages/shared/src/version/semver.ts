import type { Result } from '@cloudpilot/types';

import { ValidationError } from '../errors/errors.js';
import { err, ok } from '../result/result.js';

/** Semantic Versioning 2.0.0, without build metadata (which is not part of ordering). */
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][\w-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][\w-]*))*))?(?:\+([\w-]+(?:\.[\w-]+)*))?$/;

/**
 * A Semantic Version.
 *
 * Exists so `minimumPlatformVersion` compatibility is decided by real precedence
 * rules rather than string comparison, under which `"0.10.0" < "0.9.0"` and a
 * plugin would be rejected — or worse, accepted — for the wrong reason.
 *
 * Implemented here rather than taken as a dependency because `@cloudpilot/kernel`
 * must stay free of third-party runtime code, and only comparison is needed.
 */
export class SemVer {
  readonly #major: number;
  readonly #minor: number;
  readonly #patch: number;
  /** Dot-separated identifiers. Empty for a stable release. */
  readonly #prerelease: readonly string[];
  readonly #build: string | undefined;

  private constructor(
    major: number,
    minor: number,
    patch: number,
    prerelease: readonly string[],
    build: string | undefined,
  ) {
    this.#major = major;
    this.#minor = minor;
    this.#patch = patch;
    this.#prerelease = prerelease;
    this.#build = build;
  }

  public static parse(value: string): Result<SemVer, ValidationError> {
    const match = SEMVER_PATTERN.exec(value.trim());
    if (match === null) {
      return err(
        new ValidationError('Value is not a valid Semantic Version', { context: { value } }),
      );
    }

    const [, major, minor, patch, prerelease, build] = match;

    return ok(
      new SemVer(
        Number(major),
        Number(minor),
        Number(patch),
        prerelease === undefined ? [] : prerelease.split('.'),
        build,
      ),
    );
  }

  public get major(): number {
    return this.#major;
  }

  public get minor(): number {
    return this.#minor;
  }

  public get patch(): number {
    return this.#patch;
  }

  public get isPrerelease(): boolean {
    return this.#prerelease.length > 0;
  }

  /**
   * Precedence comparison per SemVer §11. Returns -1, 0 or 1.
   *
   * Build metadata is ignored, as the specification requires.
   */
  public compare(other: SemVer): -1 | 0 | 1 {
    const core = compareNumbers(this.#major, other.#major);
    if (core !== 0) return core;

    const minor = compareNumbers(this.#minor, other.#minor);
    if (minor !== 0) return minor;

    const patch = compareNumbers(this.#patch, other.#patch);
    if (patch !== 0) return patch;

    // A prerelease has LOWER precedence than the release it precedes:
    // 1.0.0-alpha < 1.0.0.
    if (this.#prerelease.length === 0 && other.#prerelease.length === 0) return 0;
    if (this.#prerelease.length === 0) return 1;
    if (other.#prerelease.length === 0) return -1;

    return comparePrerelease(this.#prerelease, other.#prerelease);
  }

  public equals(other: SemVer): boolean {
    return this.compare(other) === 0;
  }

  public greaterThan(other: SemVer): boolean {
    return this.compare(other) === 1;
  }

  public lessThan(other: SemVer): boolean {
    return this.compare(other) === -1;
  }

  /** True when this version is at least `minimum`. */
  public satisfiesMinimum(minimum: SemVer): boolean {
    return this.compare(minimum) >= 0;
  }

  /**
   * Whether `other` may be substituted for this version without a breaking change.
   *
   * Follows the SemVer convention that pre-1.0.0 minor bumps are breaking, which
   * matters while the platform is at 0.x: `0.1.0` and `0.2.0` are incompatible.
   */
  public isCompatibleWith(other: SemVer): boolean {
    if (this.#major !== other.#major) return false;
    if (this.#major === 0) return this.#minor === other.#minor;
    return true;
  }

  public toString(): string {
    const core = `${String(this.#major)}.${String(this.#minor)}.${String(this.#patch)}`;
    const pre = this.#prerelease.length > 0 ? `-${this.#prerelease.join('.')}` : '';
    const build = this.#build === undefined ? '' : `+${this.#build}`;
    return `${core}${pre}${build}`;
  }

  public toJSON(): string {
    return this.toString();
  }
}

function compareNumbers(left: number, right: number): -1 | 0 | 1 {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** SemVer §11.4: numeric identifiers compare numerically, alphanumerics lexically. */
function comparePrerelease(left: readonly string[], right: readonly string[]): -1 | 0 | 1 {
  const length = Math.max(left.length, right.length);

  for (let index = 0; index < length; index += 1) {
    const a = left[index];
    const b = right[index];

    // A larger set of identifiers has higher precedence when all preceding
    // identifiers are equal.
    if (a === undefined) return -1;
    if (b === undefined) return 1;

    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);

    if (aNumeric && bNumeric) {
      const numeric = compareNumbers(Number(a), Number(b));
      if (numeric !== 0) return numeric;
      continue;
    }

    // Numeric identifiers always have lower precedence than alphanumeric ones.
    if (aNumeric) return -1;
    if (bNumeric) return 1;

    if (a < b) return -1;
    if (a > b) return 1;
  }

  return 0;
}
