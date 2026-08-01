/**
 * Split 12 — the SECOND wired call site (07 §6.9's seam): a holdless one-shot capture
 * against a hot merchant payout account queues, the consumer posts the identical legs, and
 * `finalizeQueuedCapture` flips the intent inside the posting transaction.
 */
import { resetConfigWith } from '@app/config';
import { newId } from '@app/core';
import { withTransaction } from '@app/db';
import { allowAllRiskGate, ensureChartOfAccounts } from '@app/ledger';
import {
  consumeHotWritesOnce,
  ensureHotWriteQueues,
  promote,
  refreshHotSnapshot,
  registerPostingFinalizer,
  resetHotSnapshotForTests,
} from '@app/hot-accounts';
import { useTestSchema } from '@app/test-support';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { finalizeQueuedCapture, oneShotCharge, type QueuedCaptureAccepted } from '../src/intents.ts';
import { getMerchant } from '../src/merchants.ts';
import { merchant, payer, run, summedBalance } from './helpers.ts';

const db = useTestSchema();
const deps = { riskGate: allowAllRiskGate };

beforeAll(async () => {
  await resetConfigWith({ READ_SIDE_QUEUE_SUFFIX: `-${db.schema.replaceAll('_', '')}` });
  await ensureHotWriteQueues();
  resetHotSnapshotForTests();
  // The composition-root move services/api and services/hot-accounts both make (plan D6).
  registerPostingFinalizer('merchant_capture', finalizeQueuedCapture);
});
afterAll(async () => {
  resetHotSnapshotForTests();
  await resetConfigWith({ READ_SIDE_QUEUE_SUFFIX: '' });
});
beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
  await refreshHotSnapshot();
});

async function drain(): Promise<void> {
  for (let i = 0; i < 50; i += 1) {
    const r = await consumeHotWritesOnce();
    if (r.received === 0) return;
  }
}

describe('the queued capture (12 §6.9)', () => {
  it('a one-shot charge against a hot merchant queues, posts, and captures the intent', async () => {
    const m = await merchant(db, { feeBps: 250 });
    const mm = await getMerchant(m.id);
    const p = await payer(db, { funded: 10_000 });
    await run(() =>
      withTransaction(
        (tx) =>
          promote(tx, { accountId: mm!.payoutAccountId as string, reason: 'manual', actorId: newId('usr') }),
        { isolation: 'serializable' },
      ),
    );
    await refreshHotSnapshot();

    const outcome = await run(() =>
      oneShotCharge({ merchant: mm!, payerUserId: p.userId, amountCents: 10_000, channel: 'online' }, deps),
    );
    expect('hotWriteId' in outcome).toBe(true);
    const queued = outcome as QueuedCaptureAccepted;
    expect(queued.status).toBe('queued');
    expect(queued.pollUrl).toBe(`/v1/hot-writes/${queued.hotWriteId}`);

    // Parked, not captured: no money has moved yet.
    const { rows: parked } = await db.pool.query<{ state: string }>(
      `SELECT state FROM payment_intents WHERE id = $1`,
      [queued.paymentIntentId],
    );
    expect(parked[0]?.state).toBe('processing');
    expect(await summedBalance(db, mm!.payoutAccountId as string)).toBe(0);

    await run(() => drain());

    // The consumer posted the identical 3-leg capture and the finalizer flipped the intent
    // INSIDE the posting transaction.
    const { rows } = await db.pool.query<{
      state: string;
      fee_cents: string;
      net_cents: string;
      ref_id: string;
      transaction_id: string;
    }>(`SELECT state, fee_cents::text AS fee_cents, net_cents::text AS net_cents, ref_id, transaction_id
          FROM payment_intents WHERE id = $1`, [queued.paymentIntentId]);
    expect(rows[0]).toEqual({
      state: 'captured',
      fee_cents: '250',
      net_cents: '9750',
      ref_id: queued.refId,
      transaction_id: queued.transferId,
    });
    expect(await summedBalance(db, mm!.payoutAccountId as string)).toBe(9_750);

    // The header and the declared event both landed from the consumer's transaction.
    const { rows: txn } = await db.pool.query<{ type: string; status: string }>(
      `SELECT type::text AS type, status::text AS status FROM transactions WHERE id = $1`,
      [queued.transferId],
    );
    expect(txn[0]).toEqual({ type: 'merchant_payment', status: 'completed' });
    const { rows: events } = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM outbox_events
        WHERE type = 'merchant.payment.captured' AND aggregate_id = $1`,
      [queued.paymentIntentId],
    );
    expect(events[0]?.n).toBe('1');
  }, 60_000);

  it('a failed queued capture marks the intent failed with the posting failure code', async () => {
    const m = await merchant(db, { feeBps: 0, feeFixedCents: 0 });
    const mm = await getMerchant(m.id);
    const broke = await payer(db, { funded: 50 }); // less than the charge
    await run(() =>
      withTransaction(
        (tx) =>
          promote(tx, { accountId: mm!.payoutAccountId as string, reason: 'manual', actorId: newId('usr') }),
        { isolation: 'serializable' },
      ),
    );
    await refreshHotSnapshot();

    const outcome = await run(() =>
      oneShotCharge({ merchant: mm!, payerUserId: broke.userId, amountCents: 9_000, channel: 'online' }, deps),
    );
    const queued = outcome as QueuedCaptureAccepted;
    expect(queued.status).toBe('queued'); // the 202 is honest: acceptance, not outcome

    await run(() => drain());

    const { rows } = await db.pool.query<{ state: string; failure_code: string }>(
      `SELECT state, failure_code FROM payment_intents WHERE id = $1`,
      [queued.paymentIntentId],
    );
    expect(rows[0]).toEqual({ state: 'failed', failure_code: 'insufficient_funds' });
    const { rows: hw } = await db.pool.query<{ state: string; failure_code: string }>(
      `SELECT state::text AS state, failure_code FROM hot_writes WHERE id = $1`,
      [queued.hotWriteId],
    );
    expect(hw[0]).toEqual({ state: 'failed', failure_code: 'insufficient_funds' });
    expect(await summedBalance(db, mm!.payoutAccountId as string)).toBe(0);
  }, 60_000);

  it('a cpm-token one-shot stays direct even when the merchant is hot (ineligible: in-tx token consume)', async () => {
    const m = await merchant(db, { feeBps: 0, feeFixedCents: 0 });
    const mm = await getMerchant(m.id);
    await run(() =>
      withTransaction(
        (tx) =>
          promote(tx, { accountId: mm!.payoutAccountId as string, reason: 'manual', actorId: newId('usr') }),
        { isolation: 'serializable' },
      ),
    );
    await refreshHotSnapshot();
    const p = await payer(db, { funded: 2_000 });
    const { mintCustomerToken, newQrTokenId } = await import('../src/qr.ts');
    const jti = newQrTokenId();
    await db.pool.query(
      `INSERT INTO wallet_qr_tokens (id, user_id, wallet_account_id, max_amount_cents, expires_at)
       VALUES ($1, $2, $3, 5000, now() + interval '60 seconds')`,
      [jti, p.userId, p.walletId],
    );
    mintCustomerToken({ jti, maxAmountCents: 5_000, expiresAt: new Date(Date.now() + 60_000) });

    const outcome = await run(() =>
      oneShotCharge(
        { merchant: mm!, payerUserId: p.userId, amountCents: 1_000, channel: 'qr_customer', cpmJti: jti },
        deps,
      ),
    );
    expect('hotWriteId' in outcome).toBe(false); // direct: captured synchronously
    expect((outcome as { state: string }).state).toBe('captured');
    expect(await summedBalance(db, mm!.payoutAccountId as string)).toBe(1_000);
  }, 60_000);
});
