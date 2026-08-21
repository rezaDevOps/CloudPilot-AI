import { describe, expect, it } from 'vitest';

import { DomainError } from '../errors/errors.js';
import { Money } from './money.js';

/** Test helper: fails loudly rather than silently skipping assertions. */
function usd(value: string): Money {
  const result = Money.fromDecimalString(value, 'USD');
  if (!result.ok) throw new Error(`fixture is invalid: ${result.error.message}`);
  return result.value;
}

describe('Money.fromDecimalString', () => {
  it('parses a plain decimal', () => {
    expect(usd('12.34').toDecimalString()).toBe('12.34');
  });

  it('retains the full precision Cost Explorer returns', () => {
    expect(usd('0.0000000123').toDecimalString()).toBe('0.0000000123');
  });

  it('parses negative amounts, as credits and refunds require', () => {
    const credit = usd('-45.6789');
    expect(credit.toDecimalString()).toBe('-45.6789');
    expect(credit.isNegative()).toBe(true);
  });

  it('normalizes the currency code', () => {
    const result = Money.fromDecimalString('1.00', 'usd');
    expect(result.ok && result.value.currency).toBe('USD');
  });

  it.each([
    ['not-a-number', 'non-numeric'],
    ['12.34.56', 'multiple decimal points'],
    ['', 'empty'],
    ['1e5', 'exponent notation'],
    ['12,34', 'comma separator'],
  ])('rejects %s (%s)', (value) => {
    const result = Money.fromDecimalString(value, 'USD');
    expect(result.ok).toBe(false);
  });

  it.each([['US'], ['DOLLAR'], ['1SD'], ['']])('rejects invalid currency %s', (currency) => {
    const result = Money.fromDecimalString('1.00', currency);
    expect(result.ok).toBe(false);
  });

  describe('rounding beyond the retained scale', () => {
    it('rounds up when the remainder exceeds the midpoint', () => {
      expect(usd('0.00000000006').toDecimalString()).toBe('0.0000000001');
    });

    it('rounds down when the remainder is below the midpoint', () => {
      expect(usd('0.00000000004').toDecimalString()).toBe('0');
    });

    it('rounds a true midpoint to even (down from odd-adjacent zero)', () => {
      // 0.00000000005 sits exactly halfway; retained digit 0 is already even.
      expect(usd('0.00000000005').toDecimalString()).toBe('0');
    });

    it('rounds a true midpoint up when the retained digit is odd', () => {
      // 0.00000000015 sits exactly halfway; retained digit 1 is odd → round to 2.
      expect(usd('0.00000000015').toDecimalString()).toBe('0.0000000002');
    });

    it('rounds up at a midpoint with a non-zero remainder', () => {
      expect(usd('0.000000000051').toDecimalString()).toBe('0.0000000001');
    });
  });
});

describe('Money arithmetic', () => {
  it('adds exactly where floating point would not', () => {
    // 0.1 + 0.2 === 0.30000000000000004 as IEEE-754 doubles.
    expect(usd('0.1').add(usd('0.2')).toDecimalString()).toBe('0.3');
  });

  it('stays exact when summing many fractional line items', () => {
    // Summing 0.1 ten times as a float yields 0.9999999999999999.
    const items = Array.from({ length: 10 }, () => usd('0.1'));
    const total = Money.sum(items, 'USD');
    expect(total.ok && total.value.toDecimalString()).toBe('1');
  });

  it('accumulates a realistic Cost Explorer response exactly', () => {
    const amounts = ['1234.5678901234', '987.6543210987', '0.0000000001', '45678.9012345678'].map(
      usd,
    );

    // Verified against arbitrary-precision decimal arithmetic: 47901.1234457900,
    // with trailing zeros trimmed by toDecimalString.
    const total = Money.sum(amounts, 'USD');
    expect(total.ok && total.value.toDecimalString()).toBe('47901.12344579');
  });

  it('preserves a sub-cent line item that float accumulation would erase', () => {
    // The failure mode this class exists to prevent: a large amount and a tiny
    // one summed as doubles lose the tiny one entirely, because the result
    // exceeds the 53-bit mantissa's ability to represent both.
    const large = usd('9007199254.740993');
    const tiny = usd('0.0000000001');

    const total = large.add(tiny);
    expect(total.toDecimalString()).toBe('9007199254.7409930001');
    expect(total.equals(large)).toBe(false);

    // The same arithmetic in floating point silently discards the addend.
    expect(9_007_199_254.740_993 + 0.000_000_000_1).toBe(9_007_199_254.740_993);
  });

  it('subtracts', () => {
    expect(usd('100').subtract(usd('42.5')).toDecimalString()).toBe('57.5');
  });

  it('produces a negative result when subtracting a larger amount', () => {
    expect(usd('10').subtract(usd('25')).toDecimalString()).toBe('-15');
  });

  it('negates and takes absolute value', () => {
    expect(usd('-8.25').abs().toDecimalString()).toBe('8.25');
    expect(usd('8.25').negate().toDecimalString()).toBe('-8.25');
    expect(usd('8.25').abs().toDecimalString()).toBe('8.25');
  });

  it('returns a correctly denominated zero for an empty collection', () => {
    const total = Money.sum([], 'EUR');
    expect(total.ok).toBe(true);
    expect(total.ok && total.value.isZero()).toBe(true);
    expect(total.ok && total.value.currency).toBe('EUR');
  });

  it('throws on mixed currencies, because that is a programmer error', () => {
    const eur = Money.fromDecimalString('1.00', 'EUR');
    expect(eur.ok).toBe(true);
    if (!eur.ok) return;
    expect(() => usd('1.00').add(eur.value)).toThrow(DomainError);
  });
});

describe('Money.multiplyBy', () => {
  it('scales by a decimal string exactly', () => {
    const result = usd('100').multiplyBy('0.15');
    expect(result.ok && result.value.toDecimalString()).toBe('15');
  });

  it('scales by a number', () => {
    const result = usd('200').multiplyBy(1.5);
    expect(result.ok && result.value.toDecimalString()).toBe('300');
  });

  it('rounds half-to-even at the retained scale', () => {
    const result = usd('0.00000000001').multiplyBy('0.5');
    expect(result.ok && result.value.toDecimalString()).toBe('0');
  });

  it('handles negative factors', () => {
    const result = usd('50').multiplyBy('-2');
    expect(result.ok && result.value.toDecimalString()).toBe('-100');
  });

  it('rejects a malformed factor', () => {
    expect(usd('100').multiplyBy('abc').ok).toBe(false);
  });
});

describe('Money.ratioTo', () => {
  it('computes share of total', () => {
    expect(usd('25').ratioTo(usd('100'))).toBeCloseTo(0.25, 10);
  });

  it('returns 0 rather than NaN for a zero total', () => {
    expect(usd('10').ratioTo(usd('0'))).toBe(0);
  });
});

describe('Money comparison', () => {
  it('orders amounts', () => {
    expect(usd('10').compare(usd('20'))).toBe(-1);
    expect(usd('20').compare(usd('10'))).toBe(1);
    expect(usd('10').compare(usd('10'))).toBe(0);
  });

  it('sorts descending, as the top-services report requires', () => {
    const sorted = [usd('5.50'), usd('100.10'), usd('0.99')].sort((a, b) => b.compare(a));
    expect(sorted.map((m) => m.toDecimalString())).toEqual(['100.1', '5.5', '0.99']);
  });

  it('treats different currencies as unequal without throwing', () => {
    const eur = Money.fromDecimalString('1.00', 'EUR');
    expect(eur.ok && usd('1.00').equals(eur.value)).toBe(false);
  });

  it('exposes greaterThan and lessThan', () => {
    expect(usd('2').greaterThan(usd('1'))).toBe(true);
    expect(usd('1').lessThan(usd('2'))).toBe(true);
  });
});

describe('Money projection', () => {
  it('formats for display', () => {
    expect(usd('1234.5').toFormattedString('en-US')).toBe('$1,234.50');
  });

  it('serializes losslessly to JSON', () => {
    expect(usd('0.0000000123').toJSON()).toEqual({
      amount: '0.0000000123',
      currency: 'USD',
    });
  });

  it('round-trips through JSON without loss', () => {
    const original = usd('98765.4321098765');
    const restored = Money.fromDecimalString(original.toJSON().amount, original.toJSON().currency);
    expect(restored.ok && restored.value.equals(original)).toBe(true);
  });

  it('converts approximately for charting', () => {
    expect(usd('1234.56').toApproximateNumber()).toBeCloseTo(1234.56, 6);
  });

  it('renders amount and currency in toString', () => {
    expect(usd('42').toString()).toBe('42 USD');
  });
});

describe('Money.fromNumber', () => {
  it('accepts a finite literal', () => {
    const result = Money.fromNumber(19.99, 'USD');
    expect(result.ok && result.value.toDecimalString()).toBe('19.99');
  });

  it.each([[Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY]])(
    'rejects non-finite %s',
    (value) => {
      expect(Money.fromNumber(value, 'USD').ok).toBe(false);
    },
  );
});
