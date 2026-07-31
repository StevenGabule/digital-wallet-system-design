/** §9 tests 1–3 — allocation, pure, no DB. */
import { describe, expect, it } from 'vitest';
import { allocateEven } from '../src/allocate.ts';

describe('allocateEven', () => {
  it('1: the spec table rows', () => {
    expect(allocateEven(1000, 3)).toEqual([334, 333, 333]);
    expect(allocateEven(1, 5)).toEqual([1, 0, 0, 0, 0]);
  });

  it('2: exact divisions, small remainders, single participant, big odd total', () => {
    expect(allocateEven(100, 4)).toEqual([25, 25, 25, 25]);
    expect(allocateEven(7, 2)).toEqual([4, 3]);
    expect(allocateEven(1, 1)).toEqual([1]);
    const big = allocateEven(999_999_999, 7);
    expect(big.reduce((a, b) => a + b, 0)).toBe(999_999_999);
    expect(big.slice(0, 5)).toEqual([142_857_143, 142_857_143, 142_857_143, 142_857_143, 142_857_143]);
    expect(big.slice(5)).toEqual([142_857_142, 142_857_142]);
  });

  it('3: property — Σ shares === total and max − min ≤ 1, across the whole range', () => {
    // Deterministic sweep: every n, and a dense-but-bounded set of totals per n.
    for (let n = 1; n <= 25; n += 1) {
      for (const total of [1, 2, n - 1, n, n + 1, 97, 9_999, 123_457, 10_000_000].filter((t) => t >= 1)) {
        const shares = allocateEven(total, n);
        expect(shares).toHaveLength(n);
        expect(shares.reduce((a, b) => a + b, 0)).toBe(total);
        expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(1);
        expect(shares.every((s) => Number.isSafeInteger(s) && s >= 0)).toBe(true);
      }
    }
    // And a randomized layer over the full stated domain, seeded for replay.
    let seed = 0x08_08_08;
    const rand = () => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return seed / 0x80000000;
    };
    for (let i = 0; i < 2_000; i += 1) {
      const total = 1 + Math.floor(rand() * 10_000_000);
      const n = 1 + Math.floor(rand() * 25);
      const shares = allocateEven(total, n);
      expect(shares.reduce((a, b) => a + b, 0)).toBe(total);
      expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(1);
    }
  });

  it('rejects non-integers, zero, negatives, and out-of-range n', () => {
    expect(() => allocateEven(0, 3)).toThrow();
    expect(() => allocateEven(-5, 3)).toThrow();
    expect(() => allocateEven(10.5, 3)).toThrow();
    expect(() => allocateEven(100, 0)).toThrow();
    expect(() => allocateEven(100, 26)).toThrow();
  });
});
