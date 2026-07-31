/** §9 items 1–15 — the arithmetic that carries M2, exercised at its boundaries. */
import { describe, expect, it } from 'vitest';
import {
  AmountBelowMinimumError,
  buildCaptureLegs,
  buildRefundLegs,
  computeFeeSplit,
  computeRefundSplit,
} from '../src/fees.ts';

const ACCOUNTS = {
  payerAccountId: 'acc_payer',
  merchantPayoutAccountId: 'acc_merchant',
  feeRevenueAccountId: 'acc_fee_revenue_usd',
};

describe('computeFeeSplit (§6.1 boundary table)', () => {
  it.each([
    [1, 250, 0, 0, 1, 2],
    [19, 250, 0, 0, 19, 2], // just below the half-up tipping point
    [20, 250, 0, 1, 19, 3], // exactly at it
    [999, 250, 0, 25, 974, 3],
    [333, 333, 0, 11, 322, 3],
    [100, 0, 30, 30, 70, 3],
  ])('amount %i @ %ibps+%i → fee %i, net %i, %i legs', (amount, bps, fixed, fee, net, legCount) => {
    const split = computeFeeSplit(amount, { bps, fixedCents: fixed });
    expect(split).toEqual({ amountCents: amount, feeCents: fee, netCents: net });
    const legs = buildCaptureLegs({ ...ACCOUNTS, split });
    expect(legs).toHaveLength(legCount);
    // Σ legs = 0, by construction — asserted independently anyway.
    const sum = legs.reduce(
      (a, l) => a + (l.direction === 'credit' ? l.amountCents : -l.amountCents),
      0,
    );
    expect(sum).toBe(0);
    if (legCount === 2) {
      expect(legs.some((l) => l.accountId === ACCOUNTS.feeRevenueAccountId)).toBe(false);
    }
  });

  it('rejects fee >= amount: the fixed-fee case and the 10000-bps case', () => {
    expect(() => computeFeeSplit(30, { bps: 0, fixedCents: 30 })).toThrow(AmountBelowMinimumError);
    expect(() => computeFeeSplit(5000, { bps: 10000, fixedCents: 0 })).toThrow(AmountBelowMinimumError);
  });

  it('property: for amounts 1..100000 and a bps sweep, fee + net === amount and net >= 1', () => {
    for (let amount = 1; amount <= 100_000; amount += 97) {
      for (const bps of [0, 1, 250, 333, 999, 2500, 9999]) {
        let split;
        try {
          split = computeFeeSplit(amount, { bps, fixedCents: 0 });
        } catch (e) {
          expect(e).toBeInstanceOf(AmountBelowMinimumError);
          continue;
        }
        expect(split.feeCents + split.netCents).toBe(amount);
        expect(split.netCents).toBeGreaterThanOrEqual(1);
        expect(Number.isSafeInteger(split.feeCents)).toBe(true);
      }
    }
  });

  it('stays exact near the integer-arithmetic ceiling', () => {
    const amount = Math.floor(Number.MAX_SAFE_INTEGER / 10000) - 1;
    const split = computeFeeSplit(amount, { bps: 250, fixedCents: 0 });
    expect(split.feeCents + split.netCents).toBe(amount);
    expect(Number.isSafeInteger(split.feeCents)).toBe(true);
  });
});

describe('computeRefundSplit (§6.5 cumulative rounding)', () => {
  function sequence(refunds: number[], amount: number, bps: number): { fees: number[]; nets: number[] } {
    const original = computeFeeSplit(amount, { bps, fixedCents: 0 });
    let refunded = 0;
    let refundedFee = 0;
    const fees: number[] = [];
    const nets: number[] = [];
    for (const r of refunds) {
      const split = computeRefundSplit({
        originalAmountCents: amount,
        originalFeeCents: original.feeCents,
        alreadyRefundedCents: refunded,
        alreadyRefundedFeeCents: refundedFee,
        refundAmountCents: r,
      });
      fees.push(split.feeCents);
      nets.push(split.netCents);
      refunded += r;
      refundedFee += split.feeCents;
    }
    return { fees, nets };
  }

  it('333/333/334 against 1000 @ 250bps sums to EXACTLY fee 25 (per-refund rounding gives 24)', () => {
    const { fees } = sequence([333, 333, 334], 1000, 250);
    expect(fees.reduce((a, b) => a + b, 0)).toBe(25);
  });

  it('1000 one-cent refunds against 1000 @ 250bps sum to exactly 25 fee and 975 net', () => {
    const { fees, nets } = sequence(Array.from({ length: 1000 }, () => 1), 1000, 250);
    expect(fees.reduce((a, b) => a + b, 0)).toBe(25);
    expect(nets.reduce((a, b) => a + b, 0)).toBe(975);
    // Monotone, never negative, bounded by the refund amount.
    for (const [i, fee] of fees.entries()) {
      expect(fee).toBeGreaterThanOrEqual(0);
      expect(fee).toBeLessThanOrEqual(1);
      expect(nets[i]).toBeGreaterThanOrEqual(0);
    }
  });

  it('a partial refund with a 0 fee portion posts two legs; a 0 net portion posts two legs', () => {
    const zeroFee = buildRefundLegs({
      ...ACCOUNTS,
      split: { amountCents: 10, feeCents: 0, netCents: 10 },
    });
    expect(zeroFee).toHaveLength(2);
    const zeroNet = buildRefundLegs({
      ...ACCOUNTS,
      split: { amountCents: 1, feeCents: 1, netCents: 0 },
    });
    expect(zeroNet).toHaveLength(2);
  });

  it('a full refund of a zero-fee payment is an exact two-leg mirror; full refund zeroes fee_revenue', () => {
    const capture = computeFeeSplit(500, { bps: 0, fixedCents: 0 });
    const captureLegs = buildCaptureLegs({ ...ACCOUNTS, split: capture });
    const refundLegs = buildRefundLegs({ ...ACCOUNTS, split: capture });
    expect(captureLegs).toHaveLength(2);
    expect(refundLegs).toHaveLength(2);

    const feeCase = computeFeeSplit(1000, { bps: 250, fixedCents: 0 });
    const refund = computeRefundSplit({
      originalAmountCents: 1000,
      originalFeeCents: feeCase.feeCents,
      alreadyRefundedCents: 0,
      alreadyRefundedFeeCents: 0,
      refundAmountCents: 1000,
    });
    expect(refund.feeCents).toBe(feeCase.feeCents); // fee_revenue nets to zero on full refund
    expect(refund.netCents).toBe(feeCase.netCents);
  });
});
