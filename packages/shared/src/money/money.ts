import type { CurrencyCode, Result } from '@cloudpilot/types';

import { DomainError, ValidationError } from '../errors/errors.js';
import { err, ok } from '../result/result.js';

/**
 * Decimal places retained internally.
 *
 * AWS Cost Explorer returns amounts as decimal strings with up to ten
 * significant fractional digits (e.g. `"0.0000000123"`). Retaining ten places
 * captures the API's full precision, so no information is lost before
 * aggregation.
 */
const SCALE_DP = 10;
const SCALE = 10n ** BigInt(SCALE_DP);

const DECIMAL_PATTERN = /^-?\d+(?:\.\d+)?$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

/**
 * An exact monetary amount.
 *
 * Backed by a `bigint` scaled to ten decimal places rather than a `number`.
 * IEEE-754 doubles cannot represent most decimal fractions exactly, and the
 * error compounds under addition: summing thousands of Cost Explorer line items
 * as floats yields a total that is quietly wrong. For a FinOps product that is
 * the worst possible failure mode, because the output still looks plausible.
 *
 * `Money` is immutable; every operation returns a new instance. Rounding is
 * never implicit — it happens only where a caller asks for it, which keeps it a
 * presentation-layer decision rather than an accident of arithmetic.
 */
export class Money {
  readonly #minor: bigint;
  readonly #currency: CurrencyCode;

  private constructor(minor: bigint, currency: CurrencyCode) {
    this.#minor = minor;
    this.#currency = currency;
  }

  // ── Construction ──────────────────────────────────────────────────────────

  /**
   * Parses an exact decimal string, the form every cost API returns.
   *
   * Digits beyond the retained scale are rounded half-to-even (banker's
   * rounding), which avoids the upward bias that half-up introduces when
   * aggregating a large number of values.
   */
  public static fromDecimalString(value: string, currency: string): Result<Money, ValidationError> {
    const currencyResult = Money.#parseCurrency(currency);
    if (!currencyResult.ok) return currencyResult;

    const trimmed = value.trim();
    if (!DECIMAL_PATTERN.test(trimmed)) {
      return err(
        new ValidationError('Amount is not a valid decimal string', {
          context: { value, currency },
        }),
      );
    }

    const negative = trimmed.startsWith('-');
    const unsigned = negative ? trimmed.slice(1) : trimmed;
    const [integerPart = '0', fractionPart = ''] = unsigned.split('.');

    const retained = fractionPart.slice(0, SCALE_DP).padEnd(SCALE_DP, '0');
    const discarded = fractionPart.slice(SCALE_DP);

    let minor = BigInt(integerPart) * SCALE + BigInt(retained);
    if (Money.#shouldRoundAwayFromZero(discarded, minor)) minor += 1n;

    return ok(new Money(negative ? -minor : minor, currencyResult.value));
  }

  /**
   * Builds from a JavaScript number.
   *
   * Deliberately awkward to reach for. A `number` may already have lost
   * precision before this is called, so it is safe only for literals a
   * developer wrote (a budget threshold, a test fixture) — never for values
   * arriving from an API. Non-finite input is rejected.
   */
  public static fromNumber(value: number, currency: string): Result<Money, ValidationError> {
    if (!Number.isFinite(value)) {
      return err(new ValidationError('Amount must be a finite number', { context: { currency } }));
    }
    // `toFixed` beyond 20 places throws; 10 is within range and matches SCALE_DP.
    return Money.fromDecimalString(value.toFixed(SCALE_DP), currency);
  }

  public static zero(currency: string): Result<Money, ValidationError> {
    const currencyResult = Money.#parseCurrency(currency);
    return currencyResult.ok ? ok(new Money(0n, currencyResult.value)) : currencyResult;
  }

  /**
   * Sums a collection.
   *
   * `currency` is required rather than inferred from the first element, so an
   * empty collection still produces a correctly denominated zero instead of
   * failing or guessing.
   */
  public static sum(amounts: readonly Money[], currency: string): Result<Money, ValidationError> {
    const total = Money.zero(currency);
    if (!total.ok) return total;
    return ok(amounts.reduce((acc, amount) => acc.add(amount), total.value));
  }

  static #parseCurrency(currency: string): Result<CurrencyCode, ValidationError> {
    const upper = currency.trim().toUpperCase();
    if (!CURRENCY_PATTERN.test(upper)) {
      return err(
        new ValidationError('Currency must be a three-letter ISO 4217 code', {
          context: { currency },
        }),
      );
    }
    return ok(upper as CurrencyCode);
  }

  /** Half-to-even decision for digits beyond the retained scale. */
  static #shouldRoundAwayFromZero(discarded: string, retainedMinor: bigint): boolean {
    if (discarded.length === 0) return false;

    const firstDigit = discarded.charCodeAt(0) - 48;
    if (firstDigit > 5) return true;
    if (firstDigit < 5) return false;

    // Exactly at the midpoint only if every subsequent digit is zero.
    const hasRemainder = /[1-9]/.test(discarded.slice(1));
    if (hasRemainder) return true;

    // True midpoint: round to even.
    return retainedMinor % 2n === 1n;
  }

  // ── Accessors ─────────────────────────────────────────────────────────────

  public get currency(): CurrencyCode {
    return this.#currency;
  }

  public isZero(): boolean {
    return this.#minor === 0n;
  }

  public isNegative(): boolean {
    return this.#minor < 0n;
  }

  public isPositive(): boolean {
    return this.#minor > 0n;
  }

  // ── Arithmetic ────────────────────────────────────────────────────────────

  /**
   * @throws {DomainError} if currencies differ. Mixing currencies is a
   * programmer error, not a recoverable condition, so it fails loudly rather
   * than returning a `Result` that callers would be tempted to ignore.
   */
  public add(other: Money): Money {
    this.#assertSameCurrency(other, 'add');
    return new Money(this.#minor + other.#minor, this.#currency);
  }

  /** @throws {DomainError} if currencies differ. */
  public subtract(other: Money): Money {
    this.#assertSameCurrency(other, 'subtract');
    return new Money(this.#minor - other.#minor, this.#currency);
  }

  public negate(): Money {
    return new Money(-this.#minor, this.#currency);
  }

  public abs(): Money {
    return this.#minor < 0n ? this.negate() : this;
  }

  /**
   * Scales by a factor, rounding half-to-even.
   *
   * Accepts a decimal string to keep the factor itself exact; passing a
   * `number` is permitted for literals but inherits float representation error.
   */
  public multiplyBy(factor: number | string): Result<Money, ValidationError> {
    const asString = typeof factor === 'number' ? factor.toFixed(SCALE_DP) : factor.trim();
    if (!DECIMAL_PATTERN.test(asString)) {
      return err(
        new ValidationError('Factor is not a valid decimal', { context: { factor: asString } }),
      );
    }

    const parsed = Money.fromDecimalString(asString, this.#currency);
    if (!parsed.ok) return parsed;

    const product = this.#minor * parsed.value.#minor;
    return ok(new Money(Money.#divideRoundHalfEven(product, SCALE), this.#currency));
  }

  /** Integer division of scaled values with half-to-even rounding. */
  static #divideRoundHalfEven(numerator: bigint, denominator: bigint): bigint {
    const quotient = numerator / denominator;
    const remainder = numerator % denominator;
    if (remainder === 0n) return quotient;

    const twiceRemainder = (remainder < 0n ? -remainder : remainder) * 2n;
    const negative = numerator < 0n;

    if (twiceRemainder > denominator) return negative ? quotient - 1n : quotient + 1n;
    if (twiceRemainder < denominator) return quotient;
    return quotient % 2n === 0n ? quotient : negative ? quotient - 1n : quotient + 1n;
  }

  /**
   * This amount as a fraction of `total`, for share-of-spend calculations.
   *
   * Returns a `number` because the result is a ratio for display or ranking,
   * never an amount. A zero total yields `0` rather than `NaN`, so an empty
   * report renders as zeroes instead of blanks.
   */
  public ratioTo(total: Money): number {
    this.#assertSameCurrency(total, 'ratioTo');
    if (total.#minor === 0n) return 0;
    return Number(this.#minor) / Number(total.#minor);
  }

  // ── Comparison ────────────────────────────────────────────────────────────

  /** Returns -1, 0 or 1. @throws {DomainError} if currencies differ. */
  public compare(other: Money): -1 | 0 | 1 {
    this.#assertSameCurrency(other, 'compare');
    if (this.#minor < other.#minor) return -1;
    if (this.#minor > other.#minor) return 1;
    return 0;
  }

  public equals(other: Money): boolean {
    return this.#currency === other.#currency && this.#minor === other.#minor;
  }

  public greaterThan(other: Money): boolean {
    return this.compare(other) === 1;
  }

  public lessThan(other: Money): boolean {
    return this.compare(other) === -1;
  }

  // ── Projection ────────────────────────────────────────────────────────────

  /** Exact decimal string with trailing zeros removed. Lossless. */
  public toDecimalString(): string {
    const negative = this.#minor < 0n;
    const absolute = negative ? -this.#minor : this.#minor;

    const integerPart = absolute / SCALE;
    const fractionPart = (absolute % SCALE).toString().padStart(SCALE_DP, '0').replace(/0+$/, '');

    const body =
      fractionPart.length > 0
        ? `${integerPart.toString()}.${fractionPart}`
        : integerPart.toString();
    return negative ? `-${body}` : body;
  }

  /**
   * Localized currency string for display.
   *
   * This is the only place rounding to two decimal places happens, and it is
   * one-way: the underlying value keeps full precision.
   */
  public toFormattedString(locale = 'en-US'): string {
    // `Intl.NumberFormat.format` accepts a numeric string at runtime and
    // formats it exactly, avoiding the precision loss of going through
    // `number` for large amounts. Its type is the template-literal
    // `StringNumericLiteral`, which a plain `string` is not assignable to —
    // the assertion is sound because `toDecimalString` produces exactly that
    // shape from a validated bigint.
    const exact = this.toDecimalString() as `${number}`;

    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: this.#currency,
    }).format(exact);
  }

  /**
   * Lossy conversion to `number`, for charting libraries that cannot accept
   * anything else.
   *
   * Named to make the loss impossible to overlook at a call site. Never use the
   * result for arithmetic that feeds back into a monetary value.
   */
  public toApproximateNumber(): number {
    return Number(this.toDecimalString());
  }

  public toJSON(): { readonly amount: string; readonly currency: string } {
    return { amount: this.toDecimalString(), currency: this.#currency };
  }

  public toString(): string {
    return `${this.toDecimalString()} ${this.#currency}`;
  }

  #assertSameCurrency(other: Money, operation: string): void {
    if (this.#currency !== other.#currency) {
      throw new DomainError('Cannot combine amounts in different currencies', {
        context: { operation, left: this.#currency, right: other.#currency },
      });
    }
  }
}
