import { describe, expect, it } from 'vitest';
import { Money, MONEY_MAX, MONEY_MIN, MoneyError } from '../src/index.ts';

const c = (n: number) => Money.fromCents(n);

describe('Money.fromCents', () => {
  it.each([1.5, NaN, Infinity, -Infinity, 2 ** 53, MONEY_MAX + 1, MONEY_MIN - 1])(
    'rejects %p',
    (n) => {
      expect(() => Money.fromCents(n)).toThrow(MoneyError);
    },
  );

  it('accepts the boundaries', () => {
    expect(Money.fromCents(MONEY_MAX)).toBe(MONEY_MAX);
    expect(Money.fromCents(MONEY_MIN)).toBe(MONEY_MIN);
    expect(Money.zero).toBe(0);
  });

  it('MoneyError is a 400 with code money_invalid', () => {
    try {
      Money.fromCents(1.5);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(MoneyError);
      expect((e as MoneyError).httpStatus).toBe(400);
      expect((e as MoneyError).code).toBe('money_invalid');
    }
  });
});

describe('Money.parse', () => {
  it.each(['100', null, {}, [], undefined, true, 1.5])('rejects %p (no coercion)', (v) => {
    expect(() => Money.parse(v)).toThrow(MoneyError);
  });

  it('accepts integers only', () => {
    expect(Money.parse(2500)).toBe(2500);
    expect(Money.parse(-1)).toBe(-1);
  });
});

describe('Money arithmetic overflows as an error, never wraps or saturates', () => {
  it('add throws past MONEY_MAX', () => {
    expect(() => Money.add(c(MONEY_MAX), c(1))).toThrow(MoneyError);
    expect(Money.add(c(MONEY_MAX - 1), c(1))).toBe(MONEY_MAX);
  });

  it('sub throws past MONEY_MIN', () => {
    expect(() => Money.sub(c(MONEY_MIN), c(1))).toThrow(MoneyError);
    expect(Money.sub(c(MONEY_MIN + 1), c(1))).toBe(MONEY_MIN);
  });

  it('mulInt throws past the range', () => {
    expect(() => Money.mulInt(c(MONEY_MAX), 2)).toThrow(MoneyError);
    expect(() => Money.mulInt(c(MONEY_MIN), 2)).toThrow(MoneyError);
    expect(Money.mulInt(c(250), 4)).toBe(1000);
  });

  it('mulInt requires a safe integer multiplier', () => {
    expect(() => Money.mulInt(c(100), 1.5)).toThrow(MoneyError);
    expect(() => Money.mulInt(c(100), NaN)).toThrow(MoneyError);
  });

  it('sum throws on overflow and is exact otherwise', () => {
    expect(Money.sum([c(1), c(2), c(3)])).toBe(6);
    expect(Money.sum([])).toBe(0);
    expect(() => Money.sum([c(MONEY_MAX), c(MONEY_MAX)])).toThrow(MoneyError);
  });

  it('neg/abs/min/max/cmp/isZero', () => {
    expect(Money.neg(c(5))).toBe(-5);
    expect(Money.abs(c(-5))).toBe(5);
    expect(Money.min(c(-5), c(5))).toBe(-5);
    expect(Money.max(c(-5), c(5))).toBe(5);
    expect(Money.cmp(c(1), c(2))).toBe(-1);
    expect(Money.cmp(c(2), c(2))).toBe(0);
    expect(Money.cmp(c(3), c(2))).toBe(1);
    expect(Money.isZero(Money.zero)).toBe(true);
    expect(Money.isZero(c(1))).toBe(false);
  });
});

describe('Money.percentOfBps truncates toward zero (§12.15)', () => {
  it('percentOfBps(2500, 290) === 72', () => {
    expect(Money.percentOfBps(c(2500), 290)).toBe(72);
  });

  it('a negative amount truncates toward zero, NOT toward -Infinity', () => {
    // -725000 / 10000 = -72.5 -> trunc -72; Math.floor would give -73.
    expect(Money.percentOfBps(c(-2500), 290)).toBe(-72);
  });

  it('is exact when there is no remainder', () => {
    expect(Money.percentOfBps(c(10_000), 100)).toBe(100);
    expect(Money.percentOfBps(c(-10_000), 100)).toBe(-100);
  });

  it('rejects a non-integer bps', () => {
    expect(() => Money.percentOfBps(c(100), 1.5)).toThrow(MoneyError);
  });

  it('is exact when a*bps exceeds 2**53 (regression: float rounding gave one cent too many)', () => {
    // 950_000_000_001 * 9999 = 9_499_050_000_009_999, which is odd and above 2**53, so the
    // IEEE-754 product rounds UP to ...10_000 and the division then lands on a clean
    // integer one cent above the truncated answer.
    const a = Money.fromCents(950_000_000_001);
    expect(a * 9999).toBe(9_499_050_000_010_000); // the float product really is wrong
    expect(Money.percentOfBps(a, 9999)).toBe(949_905_000_000);
    expect(Money.percentOfBps(Money.neg(a), 9999)).toBe(-949_905_000_000);
  });

  it('property: agrees with exact BigInt truncation across the full legal range', () => {
    for (let i = 0; i < 500; i++) {
      const a = Money.fromCents(
        Math.floor((Math.random() * 2 - 1) * MONEY_MAX),
      );
      const bps = Math.floor(Math.random() * 1_000_000);
      const expected = Number((BigInt(a) * BigInt(bps)) / 10_000n);
      if (Math.abs(expected) > MONEY_MAX) {
        expect(() => Money.percentOfBps(a, bps)).toThrow(MoneyError);
      } else {
        expect(Money.percentOfBps(a, bps)).toBe(expected);
      }
    }
  });
});

describe('Money.allocate', () => {
  it('allocate(1000, [1,1,1]) === [334, 333, 333] (earliest-index tie-break)', () => {
    expect(Money.allocate(c(1000), [1, 1, 1])).toEqual([334, 333, 333]);
  });

  it('splits proportionally', () => {
    expect(Money.allocate(c(100), [1, 3])).toEqual([25, 75]);
    expect(Money.allocate(c(0), [1, 1])).toEqual([0, 0]);
  });

  it('gives zero-weight parties nothing', () => {
    expect(Money.allocate(c(10), [0, 1])).toEqual([0, 10]);
  });

  const badCases: [label: string, total: number, weights: number[]][] = [
    ['negative total', -1, [1, 1]],
    ['all-zero weights', 100, [0, 0]],
    ['float weight', 100, [1.5, 1]],
    ['negative weight', 100, [-1, 2]],
    ['empty weights', 100, []],
  ];
  it.each(badCases)('rejects %s', (_label, total, weights) => {
    expect(() => Money.allocate(c(total), weights)).toThrow(MoneyError);
  });

  it('accepts bps-shaped weights on a MONEY_MAX total (a*w exceeds 2**53)', () => {
    // A 97/3 fee split of the largest legal amount. The naive `a * w` intermediate is
    // 9.7e15, past 2**53 — this must still allocate exactly, not throw.
    const parts = Money.allocate(c(MONEY_MAX), [9700, 300]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(MONEY_MAX);
    expect(parts).toEqual([970_000_000_000, 30_000_000_000]);
    expect(Money.allocate(c(MONEY_MAX), [10_000, 10_000])).toEqual([
      500_000_000_000, 500_000_000_000,
    ]);
  });

  it('property: parts always sum exactly to the input (1000 random vectors, full range)', () => {
    for (let i = 0; i < 1000; i++) {
      const total = Math.floor(Math.random() * MONEY_MAX);
      const n = 1 + Math.floor(Math.random() * 8);
      const weights: number[] = Array.from({ length: n }, () =>
        Math.floor(Math.random() * 1_000_000),
      );
      // allocate requires at least one positive weight.
      if (weights.reduce((a, b) => a + b, 0) === 0) weights[0] = 1;
      const parts = Money.allocate(c(total), weights);
      expect(parts).toHaveLength(n);
      expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
      expect(parts.every((p) => p >= 0)).toBe(true);
      // A zero weight is never handed a cent.
      weights.forEach((w, j) => {
        if (w === 0) expect(parts[j]).toBe(0);
      });
    }
  });
});

describe('Money.format', () => {
  it('format(2500) === "$25.00"', () => {
    expect(Money.format(c(2500))).toBe('$25.00');
  });

  it('pads and signs', () => {
    expect(Money.format(Money.zero)).toBe('$0.00');
    expect(Money.format(c(5))).toBe('$0.05');
    expect(Money.format(c(-2500))).toBe('-$25.00');
    expect(Money.format(c(100_000_000))).toBe('$1000000.00');
  });
});
