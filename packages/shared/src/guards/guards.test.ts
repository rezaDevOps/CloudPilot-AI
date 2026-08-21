import { describe, expect, it } from 'vitest';

import { DomainError } from '../errors/errors.js';
import { assertNever, invariant, isDefined, isNonEmptyArray } from './guards.js';

describe('assertNever', () => {
  it('throws when an unhandled variant reaches it at runtime', () => {
    // Reaching this is only possible if a variant was added without updating
    // every switch — the compile error is the primary defence, this is the net.
    const unexpected = 'SOMETHING_NEW' as never;
    expect(() => assertNever(unexpected)).toThrow(DomainError);
  });

  it('names the context so the failure is diagnosable', () => {
    expect(() => assertNever('X' as never, 'ErrorCode switch')).toThrow(/ErrorCode switch/);
  });

  it('proves exhaustiveness for a discriminated union', () => {
    type Shape = { kind: 'circle'; r: number } | { kind: 'square'; side: number };

    const area = (shape: Shape): number => {
      switch (shape.kind) {
        case 'circle':
          return Math.PI * shape.r ** 2;
        case 'square':
          return shape.side ** 2;
        default:
          return assertNever(shape, 'area');
      }
    };

    expect(area({ kind: 'square', side: 3 })).toBe(9);
    expect(area({ kind: 'circle', r: 1 })).toBeCloseTo(Math.PI, 10);
  });
});

describe('isDefined', () => {
  it.each([
    [0, true],
    ['', true],
    [false, true],
    [[], true],
    [null, false],
    [undefined, false],
  ])('treats %s as defined=%s', (value, expected) => {
    expect(isDefined(value)).toBe(expected);
  });

  it('narrows a nullable array when used as a filter', () => {
    const mixed: (string | null | undefined)[] = ['a', null, 'b', undefined];
    const present: string[] = mixed.filter(isDefined);
    expect(present).toEqual(['a', 'b']);
  });
});

describe('isNonEmptyArray', () => {
  it('rejects an empty array', () => {
    expect(isNonEmptyArray([])).toBe(false);
  });

  it('accepts a populated array and narrows it', () => {
    const services: readonly string[] = ['AmazonEC2', 'AmazonS3'];
    expect(isNonEmptyArray(services)).toBe(true);

    if (isNonEmptyArray(services)) {
      // `[0]` is known to exist, so no non-null assertion is needed —
      // which is the whole point of encoding non-emptiness in the type.
      const top: string = services[0];
      expect(top).toBe('AmazonEC2');
    }
  });
});

describe('invariant', () => {
  it('passes silently when the condition holds', () => {
    expect(() => {
      invariant(true, 'should not throw');
    }).not.toThrow();
  });

  it('throws a DomainError when violated', () => {
    expect(() => {
      invariant(false, 'total must equal the sum of its parts');
    }).toThrow(DomainError);
  });

  it('includes the message so the broken assumption is identifiable', () => {
    expect(() => {
      invariant(false, 'report period must be closed');
    }).toThrow(/report period must be closed/);
  });

  it('narrows the type after asserting', () => {
    const value: string | undefined = 'present';
    invariant(value !== undefined, 'value must be present');
    expect(value.length).toBe(7);
  });
});
