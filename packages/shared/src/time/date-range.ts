import type { Iso8601Date, Result } from '@cloudpilot/types';

import { ValidationError } from '../errors/errors.js';
import { err, ok } from '../result/result.js';

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 86_400_000;

/** Validates and brands a `YYYY-MM-DD` calendar date. */
export function parseIso8601Date(value: string): Result<Iso8601Date, ValidationError> {
  const trimmed = value.trim();
  if (!ISO_DATE_PATTERN.test(trimmed)) {
    return err(new ValidationError('Date must match YYYY-MM-DD', { context: { value } }));
  }

  // `Date.parse` accepts impossible dates by rolling over (2025-02-30 becomes
  // March 2nd), so the parsed value is compared back against the input.
  const parsed = new Date(`${trimmed}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== trimmed) {
    return err(new ValidationError('Date is not a real calendar date', { context: { value } }));
  }

  return ok(trimmed as Iso8601Date);
}

/**
 * A half-open interval of calendar days, `[start, end)`.
 *
 * Half-open matches AWS Cost Explorer's `TimePeriod` exactly, and it composes:
 * consecutive ranges abut without overlapping or leaving a gap, so week-over-week
 * comparisons cannot double-count or silently drop a boundary day. Getting this
 * wrong is the classic source of off-by-one-day cost reports.
 */
export class DateRange {
  readonly #start: Iso8601Date;
  readonly #end: Iso8601Date;

  private constructor(start: Iso8601Date, end: Iso8601Date) {
    this.#start = start;
    this.#end = end;
  }

  /** @param end exclusive */
  public static create(start: string, end: string): Result<DateRange, ValidationError> {
    const startResult = parseIso8601Date(start);
    if (!startResult.ok) return startResult;

    const endResult = parseIso8601Date(end);
    if (!endResult.ok) return endResult;

    if (startResult.value >= endResult.value) {
      return err(
        new ValidationError('Range start must be strictly before its exclusive end', {
          context: { start, end },
        }),
      );
    }

    return ok(new DateRange(startResult.value, endResult.value));
  }

  /**
   * The `days`-long range ending at, but excluding, `endExclusive`.
   *
   * This is how "the previous seven days" is expressed. The caller supplies the
   * boundary — obtained from `ClockPort` — rather than this reading a clock
   * itself, which keeps report generation deterministic under test.
   */
  public static endingOn(endExclusive: string, days: number): Result<DateRange, ValidationError> {
    if (!Number.isInteger(days) || days < 1) {
      return err(new ValidationError('days must be a positive integer', { context: { days } }));
    }

    const endResult = parseIso8601Date(endExclusive);
    if (!endResult.ok) return endResult;

    const endMs = Date.parse(`${endResult.value}T00:00:00.000Z`);
    const startIso = new Date(endMs - days * MS_PER_DAY).toISOString().slice(0, 10);

    return DateRange.create(startIso, endResult.value);
  }

  public get start(): Iso8601Date {
    return this.#start;
  }

  /** Exclusive. */
  public get end(): Iso8601Date {
    return this.#end;
  }

  public get lengthInDays(): number {
    return Math.round(
      (Date.parse(`${this.#end}T00:00:00.000Z`) - Date.parse(`${this.#start}T00:00:00.000Z`)) /
        MS_PER_DAY,
    );
  }

  /**
   * The equally long range immediately preceding this one.
   *
   * The basis for week-over-week comparison. Because ranges are half-open, the
   * previous range's end is exactly this range's start — adjacent, never
   * overlapping.
   */
  public previous(): DateRange {
    const startMs = Date.parse(`${this.#start}T00:00:00.000Z`);
    const previousStart = new Date(startMs - this.lengthInDays * MS_PER_DAY)
      .toISOString()
      .slice(0, 10);

    // Safe: derived from an already-valid range, so the invariants hold.
    return new DateRange(previousStart as Iso8601Date, this.#start);
  }

  public contains(date: Iso8601Date): boolean {
    return date >= this.#start && date < this.#end;
  }

  public equals(other: DateRange): boolean {
    return this.#start === other.#start && this.#end === other.#end;
  }

  public toJSON(): { readonly start: string; readonly end: string } {
    return { start: this.#start, end: this.#end };
  }

  public toString(): string {
    return `[${this.#start}, ${this.#end})`;
  }
}
