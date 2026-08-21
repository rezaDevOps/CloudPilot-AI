import { describe, expect, it } from 'vitest';

import { DateRange, parseIso8601Date } from './date-range.js';

function range(start: string, end: string): DateRange {
  const result = DateRange.create(start, end);
  if (!result.ok) throw new Error(`fixture is invalid: ${result.error.message}`);
  return result.value;
}

describe('parseIso8601Date', () => {
  it('accepts a valid calendar date', () => {
    const result = parseIso8601Date('2026-08-04');
    expect(result.ok && result.value).toBe('2026-08-04');
  });

  it('accepts a leap day in a leap year', () => {
    expect(parseIso8601Date('2024-02-29').ok).toBe(true);
  });

  it('rejects a leap day in a non-leap year', () => {
    // `new Date('2025-02-29')` silently rolls over to March 1st; the
    // round-trip check is what catches it.
    expect(parseIso8601Date('2025-02-29').ok).toBe(false);
  });

  it.each([
    ['2026-13-01', 'month out of range'],
    ['2026-04-31', 'day out of range for the month'],
    ['26-08-04', 'two-digit year'],
    ['2026/08/04', 'wrong separator'],
    ['2026-08-04T00:00:00Z', 'datetime rather than date'],
    ['', 'empty'],
  ])('rejects %s (%s)', (value) => {
    expect(parseIso8601Date(value).ok).toBe(false);
  });
});

describe('DateRange.create', () => {
  it('creates a valid half-open range', () => {
    const result = DateRange.create('2026-07-28', '2026-08-04');
    expect(result.ok && result.value.lengthInDays).toBe(7);
  });

  it('rejects an inverted range', () => {
    expect(DateRange.create('2026-08-04', '2026-07-28').ok).toBe(false);
  });

  it('rejects an empty range, since start must be strictly before end', () => {
    expect(DateRange.create('2026-08-04', '2026-08-04').ok).toBe(false);
  });

  it('propagates a malformed date', () => {
    expect(DateRange.create('not-a-date', '2026-08-04').ok).toBe(false);
    expect(DateRange.create('2026-08-04', 'not-a-date').ok).toBe(false);
  });
});

describe('DateRange.endingOn', () => {
  it('builds the previous seven days, excluding the boundary', () => {
    const result = DateRange.endingOn('2026-08-04', 7);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.start).toBe('2026-07-28');
    expect(result.value.end).toBe('2026-08-04');
    expect(result.value.lengthInDays).toBe(7);
  });

  it('excludes the end date itself', () => {
    const weekly = range('2026-07-28', '2026-08-04');
    expect(weekly.contains('2026-08-03' as never)).toBe(true);
    expect(weekly.contains('2026-08-04' as never)).toBe(false);
  });

  it('crosses a month boundary correctly', () => {
    const result = DateRange.endingOn('2026-03-03', 7);
    expect(result.ok && result.value.start).toBe('2026-02-24');
  });

  it('crosses a year boundary correctly', () => {
    const result = DateRange.endingOn('2026-01-03', 7);
    expect(result.ok && result.value.start).toBe('2025-12-27');
  });

  it('crosses a leap day correctly', () => {
    const result = DateRange.endingOn('2024-03-02', 7);
    expect(result.ok && result.value.start).toBe('2024-02-24');
  });

  it.each([[0], [-1], [1.5]])('rejects a non-positive-integer day count: %s', (days) => {
    expect(DateRange.endingOn('2026-08-04', days).ok).toBe(false);
  });
});

describe('DateRange.previous', () => {
  it('abuts the current range without overlapping or gapping', () => {
    const current = range('2026-07-28', '2026-08-04');
    const previous = current.previous();

    // Half-open ranges make this exact: the boundary day belongs to exactly one.
    expect(previous.end).toBe(current.start);
    expect(previous.start).toBe('2026-07-21');
    expect(previous.lengthInDays).toBe(current.lengthInDays);
  });

  it('never double-counts the boundary day', () => {
    const current = range('2026-07-28', '2026-08-04');
    const previous = current.previous();
    const boundary = '2026-07-28' as never;

    expect(previous.contains(boundary)).toBe(false);
    expect(current.contains(boundary)).toBe(true);
  });

  it('crosses a year boundary correctly', () => {
    const previous = range('2026-01-01', '2026-01-08').previous();
    expect(previous.start).toBe('2025-12-25');
    expect(previous.end).toBe('2026-01-01');
  });
});

describe('DateRange projection', () => {
  it('compares by value', () => {
    expect(range('2026-07-28', '2026-08-04').equals(range('2026-07-28', '2026-08-04'))).toBe(true);
    expect(range('2026-07-28', '2026-08-04').equals(range('2026-07-21', '2026-07-28'))).toBe(false);
  });

  it('serializes to JSON', () => {
    expect(range('2026-07-28', '2026-08-04').toJSON()).toEqual({
      start: '2026-07-28',
      end: '2026-08-04',
    });
  });

  it('renders half-open interval notation', () => {
    expect(range('2026-07-28', '2026-08-04').toString()).toBe('[2026-07-28, 2026-08-04)');
  });
});
