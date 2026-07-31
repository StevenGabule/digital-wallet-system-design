/** §9.4's pure half — the construction, the pro-rata, the coverage substitution. */
import { describe, expect, it } from 'vitest';
import { allocatePartial, planLegs, planWriteOff, requiresFourEyes } from '../src/plan.ts';
import type { OriginalLeg } from '../src/plan.ts';

/** The §6.2 worked example: a merchant payment with a fee. */
const MERCHANT_PAYMENT: readonly OriginalLeg[] = [
  { accountId: 'acc_payer_wallet', accountKind: 'user_wallet', direction: 'debit', amountCents: 10_000 },
  { accountId: 'acc_mer_payout', accountKind: 'merchant_payout', direction: 'credit', amountCents: 9_700 },
  { accountId: 'acc_fee_revenue_usd', accountKind: 'fee_revenue', direction: 'credit', amountCents: 300 },
];

const covered = (entries: [string, number][]) => new Map(entries);
const signedSum = (legs: readonly { direction: string; amountCents: number }[]) =>
  legs.reduce((a, l) => a + (l.direction === 'credit' ? l.amountCents : -l.amountCents), 0);

describe('full reversal (§6.2)', () => {
  it('mirrors every leg with flipped direction and sums to zero', () => {
    const plan = planLegs({
      shape: 'full_reversal',
      originalLegs: MERCHANT_PAYMENT,
      totalCents: 10_000,
      availableByAccount: covered([['acc_mer_payout', 9_700]]),
    });
    expect(plan.shortfall).toBeNull();
    expect(signedSum(plan.legs)).toBe(0);
    const byAccount = new Map(plan.legs.map((l) => [l.accountId, l]));
    expect(byAccount.get('acc_payer_wallet')).toMatchObject({ direction: 'credit', amountCents: 10_000 });
    expect(byAccount.get('acc_mer_payout')).toMatchObject({ direction: 'debit', amountCents: 9_700 });
    expect(byAccount.get('acc_fee_revenue_usd')).toMatchObject({ direction: 'debit', amountCents: 300 });
  });
});

describe('partial reversal pro-rata (§6.3)', () => {
  it('the worked example exactly: A=3333 of T=10000 → 3333 / 3234 / 99', () => {
    const plan = planLegs({
      shape: 'partial_reversal',
      originalLegs: MERCHANT_PAYMENT,
      claimantAccountId: 'acc_payer_wallet',
      amountCents: 3_333,
      totalCents: 10_000,
      availableByAccount: covered([['acc_mer_payout', 99_999]]),
    });
    const byAccount = new Map(plan.legs.map((l) => [l.accountId, l.amountCents]));
    expect(byAccount.get('acc_payer_wallet')).toBe(3_333);
    expect(byAccount.get('acc_mer_payout')).toBe(3_234); // floor 3232 + residual 2
    expect(byAccount.get('acc_fee_revenue_usd')).toBe(99);
    expect(signedSum(plan.legs)).toBe(0);
  });

  it('re-planning yields identical legs — deterministic residual', () => {
    const run = () =>
      allocatePartial(MERCHANT_PAYMENT, 'acc_payer_wallet', 3_333, 10_000);
    expect([...run().entries()].sort()).toEqual([...run().entries()].sort());
  });

  it('1 cent on a 3-leg payment omits zero legs and still sums to zero', () => {
    const plan = planLegs({
      shape: 'partial_reversal',
      originalLegs: MERCHANT_PAYMENT,
      claimantAccountId: 'acc_payer_wallet',
      amountCents: 1,
      totalCents: 10_000,
      availableByAccount: covered([['acc_mer_payout', 99_999]]),
    });
    expect(plan.legs.every((l) => l.amountCents > 0)).toBe(true);
    expect(signedSum(plan.legs)).toBe(0);
    // fee share floors to zero → the fee account has no leg at all.
    expect(plan.legs.some((l) => l.accountId === 'acc_fee_revenue_usd')).toBe(false);
  });

  it('property: for 500 random (A, T) pairs the allocation sums exactly and balances', () => {
    let seed = 0x10_10;
    const rand = () => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return seed / 0x80000000;
    };
    for (let i = 0; i < 500; i += 1) {
      const total = 100 + Math.floor(rand() * 1_000_000);
      const fee = Math.floor(total * 0.03);
      const net = total - fee;
      const amount = 1 + Math.floor(rand() * total);
      const legs: OriginalLeg[] = [
        { accountId: 'acc_w', accountKind: 'user_wallet', direction: 'debit', amountCents: total },
        { accountId: 'acc_m', accountKind: 'merchant_payout', direction: 'credit', amountCents: net },
        { accountId: 'acc_f', accountKind: 'fee_revenue', direction: 'credit', amountCents: fee },
      ];
      const plan = planLegs({
        shape: amount === total ? 'full_reversal' : 'partial_reversal',
        originalLegs: legs,
        claimantAccountId: 'acc_w',
        amountCents: amount,
        totalCents: total,
        availableByAccount: covered([['acc_m', Number.MAX_SAFE_INTEGER]]),
      });
      expect(signedSum(plan.legs)).toBe(0);
      expect(plan.legs.every((l) => Number.isSafeInteger(l.amountCents) && l.amountCents > 0)).toBe(true);
    }
  });
});

describe('coverage substitution (§6.4)', () => {
  it('the hard case exactly: merchant has 2000 of a 9700 clawback → 7700 to suspense', () => {
    const plan = planLegs({
      shape: 'full_reversal',
      originalLegs: MERCHANT_PAYMENT,
      totalCents: 10_000,
      availableByAccount: covered([['acc_mer_payout', 2_000]]),
    });
    const byKey = new Map(plan.legs.map((l) => [`${l.accountId}:${l.direction}`, l.amountCents]));
    expect(byKey.get('acc_payer_wallet:credit')).toBe(10_000); // claimant whole, in full
    expect(byKey.get('acc_mer_payout:debit')).toBe(2_000); // everything they have
    expect(byKey.get('acc_suspense_usd:debit')).toBe(7_700); // the unrecovered clawback
    expect(byKey.get('acc_fee_revenue_usd:debit')).toBe(300);
    expect(signedSum(plan.legs)).toBe(0);
    expect(plan.shortfall).toMatchObject({ shortfallAccountId: 'acc_mer_payout', amountCents: 7_700 });
  });

  it('exact cover → no suspense leg; zero balance → whole clawback to suspense, no zero leg', () => {
    const exact = planLegs({
      shape: 'full_reversal',
      originalLegs: MERCHANT_PAYMENT,
      totalCents: 10_000,
      availableByAccount: covered([['acc_mer_payout', 9_700]]),
    });
    expect(exact.shortfall).toBeNull();
    expect(exact.legs.some((l) => l.accountId === 'acc_suspense_usd')).toBe(false);

    const broke = planLegs({
      shape: 'full_reversal',
      originalLegs: MERCHANT_PAYMENT,
      totalCents: 10_000,
      availableByAccount: covered([['acc_mer_payout', 0]]),
    });
    expect(broke.shortfall?.amountCents).toBe(9_700);
    expect(broke.legs.some((l) => l.accountId === 'acc_mer_payout')).toBe(false); // no zero leg
    expect(signedSum(broke.legs)).toBe(0);
  });

  it('property: the constrained account is never debited beyond its available (200 pairs)', () => {
    let seed = 0x6a5;
    const rand = () => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return seed / 0x80000000;
    };
    for (let i = 0; i < 200; i += 1) {
      const clawback = 1 + Math.floor(rand() * 100_000);
      const balance = Math.floor(rand() * 100_000);
      const plan = planLegs({
        shape: 'full_reversal',
        originalLegs: [
          { accountId: 'acc_w', accountKind: 'user_wallet', direction: 'debit', amountCents: clawback },
          { accountId: 'acc_m', accountKind: 'merchant_payout', direction: 'credit', amountCents: clawback },
        ],
        totalCents: clawback,
        availableByAccount: covered([['acc_m', balance]]),
      });
      const merchantDebit = plan.legs.find((l) => l.accountId === 'acc_m')?.amountCents ?? 0;
      expect(merchantDebit).toBeLessThanOrEqual(balance);
      expect(signedSum(plan.legs)).toBe(0);
    }
  });
});

describe('write-off and four-eyes (§6.4/§6.8)', () => {
  it('one shape: credit suspense / debit fee_revenue', () => {
    const plan = planWriteOff(7_700);
    expect(plan.legs).toEqual([
      { accountId: 'acc_suspense_usd', direction: 'credit', amountCents: 7_700 },
      { accountId: 'acc_fee_revenue_usd', direction: 'debit', amountCents: 7_700 },
    ]);
  });

  it('threshold, suspense-of-any-size, and write-off each force approval', () => {
    const base = { shape: 'full_reversal' as const, amountCents: 100, opensSuspensePosition: false, thresholdCents: 50_000 };
    expect(requiresFourEyes(base)).toBe(false);
    expect(requiresFourEyes({ ...base, amountCents: 50_000 })).toBe(true);
    expect(requiresFourEyes({ ...base, opensSuspensePosition: true })).toBe(true); // 1-cent loss still counts
    expect(requiresFourEyes({ ...base, shape: 'suspense_write_off' })).toBe(true);
  });
});
