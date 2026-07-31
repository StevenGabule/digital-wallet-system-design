/** §9.1 — four-eyes cannot be bypassed, including with the service layer taken out. */
import { beforeEach, describe, expect, it } from 'vitest';
import { resetConfigWith } from '@app/config';
import { newId, type Money } from '@app/core';
import { withTransaction, type Tx } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { ensureChartOfAccounts, postEntries } from '@app/ledger';
import { approveReversal, requestReversal } from '../src/reversals.ts';
import { agent, codeOf, ledgerSum, originalPayment, run, wallet } from './helpers.ts';

const db = useTestSchema();

const inTx = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
  run(() => withTransaction(fn, { isolation: 'serializable' }));

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

describe('§9.1 four-eyes', () => {
  it('the requester cannot approve their own request; no entries carry the ref', async () => {
    const payer = await wallet(db, 100_000);
    const merchant = await wallet(db, 0, 'merchant_payout');
    const { refId } = await originalPayment(db, payer, merchant, 60_000, 1_800);
    const a = agent();

    const request = await inTx((tx) =>
      requestReversal(tx, a, { shape: 'full_reversal', originalRefId: refId, reasonCode: 'agent_error' }),
    );
    expect(request.requiresApproval).toBe(true); // ≥ $500
    expect(request.status).toBe('pending_approval');

    await expect(inTx((tx) => approveReversal(tx, a, request.id))).rejects.toMatchObject({
      code: 'self_approval_forbidden',
      httpStatus: 403,
    });

    const { rows } = await db.pool.query(`SELECT id FROM ledger_entries WHERE reverses_ref_id = $1`, [refId]);
    expect(rows).toHaveLength(0);
  });

  it('the DB constraints hold even against direct SQL (the service layer removed)', async () => {
    const payer = await wallet(db, 100_000);
    const merchant = await wallet(db, 0, 'merchant_payout');
    const { refId } = await originalPayment(db, payer, merchant, 60_000, 0);
    const request = await inTx((tx) =>
      requestReversal(tx, agent(), { shape: 'full_reversal', originalRefId: refId, reasonCode: 'x' }),
    );

    await expect(
      db.pool.query(
        `UPDATE reversal_requests SET approved_by_agent_id = requested_by_agent_id, approved_at = now() WHERE id = $1`,
        [request.id],
      ),
    ).rejects.toMatchObject({ constraint: 'rvr_no_self_approval' });

    await expect(
      db.pool.query(
        `UPDATE reversal_requests SET status = 'executed', executed_ref_id = 'ref_x' WHERE id = $1`,
        [request.id],
      ),
    ).rejects.toMatchObject({ constraint: 'rvr_four_eyes' });

    const second = await inTx((tx) =>
      requestReversal(tx, agent(), {
        shape: 'partial_reversal', originalRefId: refId, amountCents: 100 as Money, reasonCode: 'x',
      }),
    );
    expect(second.status).toBe('executed'); // $1, no approval needed
    await expect(
      db.pool.query(
        `UPDATE reversal_requests SET status = 'executed', executed_ref_id = $2, approved_by_agent_id = 'agt_other', approved_at = now() WHERE id = $1`,
        [request.id, second.executedRefId],
      ),
    ).rejects.toMatchObject({ constraint: 'rvr_executed_ref_uniq' });
  });

  it('requires_approval is frozen at request time — config changes cannot retro-toggle it', async () => {
    const payer = await wallet(db, 100_000);
    const merchant = await wallet(db, 0, 'merchant_payout');
    const { refId } = await originalPayment(db, payer, merchant, 60_000, 0);

    const high = await inTx((tx) =>
      requestReversal(tx, agent(), {
        shape: 'partial_reversal', originalRefId: refId, amountCents: 55_000 as Money, reasonCode: 'x',
      }),
    );
    expect(high.requiresApproval).toBe(true);

    await resetConfigWith({ SUPPORT_FOUR_EYES_THRESHOLD_CENTS: '100' });
    try {
      await expect(
        db.pool.query(
          `UPDATE reversal_requests SET status = 'executed', executed_ref_id = 'ref_y' WHERE id = $1`,
          [high.id],
        ),
      ).rejects.toMatchObject({ constraint: 'rvr_four_eyes' });

      const low = await inTx((tx) =>
        requestReversal(tx, agent(), {
          shape: 'partial_reversal', originalRefId: refId, amountCents: 200 as Money, reasonCode: 'x',
        }),
      );
      expect(low.requiresApproval).toBe(true); // the NEW threshold (100) governs new requests
    } finally {
      await resetConfigWith({ SUPPORT_FOUR_EYES_THRESHOLD_CENTS: undefined });
    }
  });

  it('a 1-cent suspense position forces approval regardless of amount', async () => {
    const payer = await wallet(db, 100_000);
    const merchant = await wallet(db, 0, 'merchant_payout');
    const { refId } = await originalPayment(db, payer, merchant, 10_000, 0);
    // Drain the merchant by 1 cent so a full reversal is exactly 1 cent short.
    await inTx((tx) =>
      postEntries(tx, {
        refId: newId('ref'),
        legs: [
          { accountId: merchant.walletId, direction: 'debit', amountCents: 1 as Money },
          { accountId: 'acc_payout_clearing_usd', direction: 'credit', amountCents: 1 as Money },
        ],
      }),
    );

    const request = await inTx((tx) =>
      requestReversal(tx, agent(), { shape: 'full_reversal', originalRefId: refId, reasonCode: 'x' }),
    );
    expect(request.requiresApproval).toBe(true); // the platform is taking a 1-cent loss
    expect(request.plan?.shortfall?.amountCents).toBe(1);
  });

  it('CONCURRENT approvals: exactly one executes, one reversing group (Promise.all)', async () => {
    const payer = await wallet(db, 200_000);
    const merchant = await wallet(db, 0, 'merchant_payout');
    const { refId } = await originalPayment(db, payer, merchant, 60_000, 0);
    const request = await inTx((tx) =>
      requestReversal(tx, agent(), { shape: 'full_reversal', originalRefId: refId, reasonCode: 'x' }),
    );
    const results = await Promise.allSettled([
      inTx((tx) => approveReversal(tx, agent(), request.id)),
      inTx((tx) => approveReversal(tx, agent(), request.id)),
    ]);
    const codes = results.map(codeOf).sort();
    expect(codes.filter((x) => x === 'ok')).toHaveLength(1);
    expect(codes).toContain('request_not_pending');

    const { rows: groups } = await db.pool.query<{ ref_id: string }>(
      `SELECT DISTINCT ref_id FROM ledger_entries WHERE reverses_ref_id = $1`,
      [refId],
    );
    expect(groups).toHaveLength(1);
    expect(await ledgerSum(db)).toBe(0);
  });

  it('CONCURRENT partials that together exceed the original: one 409, Σ ≤ original; a fitting third posts', async () => {
    const payer = await wallet(db, 200_000);
    const merchant = await wallet(db, 0, 'merchant_payout');
    const { refId } = await originalPayment(db, payer, merchant, 10_000, 0);
    const mk = (cents: number) =>
      inTx((tx) =>
        requestReversal(tx, agent(), {
          shape: 'partial_reversal', originalRefId: refId, amountCents: cents as Money, reasonCode: 'x',
        }),
      );
    const results = await Promise.allSettled([mk(7_000), mk(7_000)]);
    const codes = results.map(codeOf).sort();
    expect(codes.filter((x) => x === 'ok')).toHaveLength(1);
    expect(codes).toContain('reversal_exceeds_original');

    const { rows } = await db.pool.query<{ s: string }>(
      `SELECT COALESCE(SUM(amount_cents), 0)::text AS s FROM reversal_requests
        WHERE original_ref_id = $1 AND status = 'executed'`,
      [refId],
    );
    expect(Number(rows[0]?.s)).toBeLessThanOrEqual(10_000);

    const third = await mk(3_000);
    expect(third.status).toBe('executed');
    expect(await ledgerSum(db)).toBe(0);
  });
});
