/**
 * §9 tests 28–33 under plan D1 (R3 binds): merchant_payout NEVER goes negative — a
 * refund-after-payout routes the shortfall to suspense and blocks payouts. Plus the
 * §6.5 dedupe and cumulative-fee behaviour, integration-grade.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { newId, type Money } from '@app/core';
import { withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { allowAllRiskGate, ensureChartOfAccounts, postEntries } from '@app/ledger';
import { oneShotCharge, type IntentRow } from '../src/intents.ts';
import { getMerchant } from '../src/merchants.ts';
import { postRefund } from '../src/refunds.ts';
import { fund, merchant, payer, refSum, run, summedBalance, type Payer, type TestMerchant } from './helpers.ts';

const db = useTestSchema();
const deps = { riskGate: allowAllRiskGate };

let m: TestMerchant;
let p: Payer;

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
  m = await merchant(db, { feeBps: 250 });
  p = await payer(db, { funded: 50_000 });
});

async function capture(amountCents: number): Promise<IntentRow> {
  const mm = await getMerchant(m.id);
  return run(() => oneShotCharge({ merchant: mm!, payerUserId: p.userId, amountCents, channel: 'online' }, deps)) as Promise<IntentRow>;
}

/** Simulate 05's settled payout: drain the merchant balance to payout clearing. */
async function sweepPayout(amountCents: number): Promise<void> {
  await run(() =>
    withTransaction(
      (tx) =>
        postEntries(tx, {
          refId: newId('ref'),
          legs: [
            { accountId: m.payoutAccountId, direction: 'debit', amountCents: amountCents as Money },
            { accountId: 'acc_payout_clearing_usd', direction: 'credit', amountCents: amountCents as Money },
          ],
        }),
      { isolation: 'serializable' },
    ),
  );
}

describe('refunds (§6.5, §6.6 under D1)', () => {
  it('full refund reverses the capture: payer whole again, merchant 0, fee_revenue 0 for the pair (15)', async () => {
    const intent = await capture(10_000);
    const refund = await run(() =>
      postRefund({
        paymentIntentId: intent.id,
        merchantRefundRef: 'r1',
        reason: 'requested_by_customer',
        initiatedBy: 'merchant',
        actorId: m.ownerUserId,
      }),
    );
    expect(refund.amountCents).toBe(10_000);
    expect(refund.feeCents).toBe(250);
    expect(refund.netCents).toBe(9_750);
    expect(refund.shortfallCents).toBe(0);
    expect(refund.reversesRefId).toBe(intent.ref_id);
    expect(await refSum(db, refund.refId)).toBe(0);
    expect(await summedBalance(db, p.walletId)).toBe(50_000);
    expect(await summedBalance(db, m.payoutAccountId)).toBe(0);
    expect(await summedBalance(db, 'acc_fee_revenue_usd')).toBe(0);

    // reverses_ref_id stamped on every leg (M9).
    const { rows } = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ledger_entries WHERE ref_id = $1 AND reverses_ref_id = $2`,
      [refund.refId, intent.ref_id],
    );
    expect(Number(rows[0]?.n)).toBeGreaterThanOrEqual(2);
  });

  it('same merchantRefundRef replays the ORIGINAL refund; a different ref refunds the rest (§6.5)', async () => {
    const intent = await capture(10_000);
    const first = await run(() =>
      postRefund({
        paymentIntentId: intent.id,
        merchantRefundRef: 'dup',
        amountCents: 4_000,
        reason: 'requested_by_customer',
        initiatedBy: 'merchant',
        actorId: m.ownerUserId,
      }),
    );
    const replay = await run(() =>
      postRefund({
        paymentIntentId: intent.id,
        merchantRefundRef: 'dup',
        amountCents: 4_000,
        reason: 'requested_by_customer',
        initiatedBy: 'merchant',
        actorId: m.ownerUserId,
      }),
    );
    expect(replay.replayed).toBe(true);
    expect(replay.id).toBe(first.id);
    const { rows } = await db.pool.query(`SELECT id FROM refunds WHERE payment_intent_id = $1`, [intent.id]);
    expect(rows).toHaveLength(1);

    const rest = await run(() =>
      postRefund({
        paymentIntentId: intent.id,
        merchantRefundRef: 'rest',
        reason: 'requested_by_customer',
        initiatedBy: 'merchant',
        actorId: m.ownerUserId,
      }),
    );
    expect(rest.amountCents).toBe(6_000);
    // Cumulative fee across the sequence is exactly the original 250.
    expect(first.feeCents + rest.feeCents).toBe(250);
    expect(await summedBalance(db, 'acc_fee_revenue_usd')).toBe(0);
  });

  it('refund beyond the remaining amount → 422; refunded_cents never exceeds amount_cents', async () => {
    const intent = await capture(1_000);
    await run(() =>
      postRefund({
        paymentIntentId: intent.id,
        merchantRefundRef: 'a',
        amountCents: 800,
        reason: 'duplicate',
        initiatedBy: 'merchant',
        actorId: m.ownerUserId,
      }),
    );
    await expect(
      run(() =>
        postRefund({
          paymentIntentId: intent.id,
          merchantRefundRef: 'b',
          amountCents: 300,
          reason: 'duplicate',
          initiatedBy: 'merchant',
          actorId: m.ownerUserId,
        }),
      ),
    ).rejects.toMatchObject({ code: 'refund_exceeds_remaining' });
  });

  it('28+29 (D1): refund after the payout swept the funds → shortfall to suspense, zero-sum ref, NO negative merchant balance', async () => {
    const intent = await capture(10_000); // merchant nets 9750
    await sweepPayout(9_750); // 05 settled the payout; merchant_payout is 0
    expect(await summedBalance(db, m.payoutAccountId)).toBe(0);

    const refund = await run(() =>
      postRefund({
        paymentIntentId: intent.id,
        merchantRefundRef: 'after-payout',
        reason: 'requested_by_customer',
        initiatedBy: 'support',
        actorId: 'usr_support',
      }),
    );
    expect(refund.shortfallCents).toBe(9_750); // the whole net came from suspense
    expect(await refSum(db, refund.refId)).toBe(0); // 29
    expect(await summedBalance(db, m.payoutAccountId)).toBe(0); // NEVER negative (R3)
    expect(await summedBalance(db, 'acc_suspense_usd')).toBe(-9_750); // the receivable
    expect(await summedBalance(db, p.walletId)).toBe(50_000);
    expect(await summedBalance(db, 'acc_fee_revenue_usd')).toBe(0);

    // 30's replacement: the merchant is BLOCKED, with the event.
    const { rows } = await db.pool.query<{ payout_blocked_reason: string }>(
      `SELECT payout_blocked_reason FROM merchants WHERE id = $1`,
      [m.id],
    );
    expect(rows[0]?.payout_blocked_reason).toBe('refund_shortfall');
    const { rows: events } = await db.pool.query<{ type: string }>(
      `SELECT type FROM outbox_events WHERE aggregate_id = $1`,
      [m.id],
    );
    expect(events.some((e) => e.type === 'merchant.payout.blocked')).toBe(true);
  });

  it('partial cover: a refund larger than the remaining balance splits merchant/suspense', async () => {
    const intent = await capture(10_000); // net 9750
    await sweepPayout(6_000); // 3750 left on the account

    const refund = await run(() =>
      postRefund({
        paymentIntentId: intent.id,
        merchantRefundRef: 'split',
        reason: 'requested_by_customer',
        initiatedBy: 'support',
        actorId: 'usr_support',
      }),
    );
    expect(refund.netCents).toBe(9_750);
    expect(refund.shortfallCents).toBe(6_000); // 9750 − 3750 available
    expect(await summedBalance(db, m.payoutAccountId)).toBe(0);
    expect(await summedBalance(db, 'acc_suspense_usd')).toBe(-6_000);
  });

  it('31 (D1): later captures accrue normally; clearing the block re-enables payouts', async () => {
    const intent = await capture(10_000);
    await sweepPayout(9_750);
    await run(() =>
      postRefund({
        paymentIntentId: intent.id,
        merchantRefundRef: 'r',
        reason: 'requested_by_customer',
        initiatedBy: 'support',
        actorId: 'usr_support',
      }),
    );
    await capture(4_000); // accrual is NOT gated by the block
    expect(await summedBalance(db, m.payoutAccountId)).toBe(3_900);
    // Ops clears the receivable out of band (10's queue); the block lifts by hand.
    await db.pool.query(`UPDATE merchants SET payout_blocked_reason = NULL WHERE id = $1`, [m.id]);
    const { rows } = await db.pool.query<{ payout_blocked_reason: string | null }>(
      `SELECT payout_blocked_reason FROM merchants WHERE id = $1`,
      [m.id],
    );
    expect(rows[0]?.payout_blocked_reason).toBeNull();
  });

  it('32: the same path cannot drive a user_wallet negative (the asymmetry)', async () => {
    const broke = await payer(db, { funded: 500 });
    await expect(
      run(() =>
        withTransaction(
          (tx) =>
            postEntries(tx, {
              refId: newId('ref'),
              legs: [
                { accountId: broke.walletId, direction: 'debit', amountCents: 600 as Money },
                { accountId: 'acc_suspense_usd', direction: 'credit', amountCents: 600 as Money },
              ],
            }),
          { isolation: 'serializable' },
        ),
      ),
    ).rejects.toMatchObject({ code: 'insufficient_funds' });
  });

  it('refunding an uncaptured intent → 409 payment_not_captured', async () => {
    const mm = await getMerchant(m.id);
    const { createIntent } = await import('../src/intents.ts');
    const intent = await run(() => createIntent(mm!, { amountCents: 1_000 }));
    await expect(
      run(() =>
        postRefund({
          paymentIntentId: intent.id,
          merchantRefundRef: 'x',
          reason: 'duplicate',
          initiatedBy: 'merchant',
          actorId: m.ownerUserId,
        }),
      ),
    ).rejects.toMatchObject({ code: 'payment_not_captured' });
  });
});
