/**
 * 16-card-chargebacks/spec.md §6.7 — 10's reversal path refuses every card movement.
 *
 * A card movement (14's `card_transactions`) is the network's money as much as ours. Reversing
 * one here credits the wallet and debits `card_settlement` with no network movement behind it,
 * so the network still collects: the platform pays twice and the loss hides in
 * `card_settlement`. The only correct remedy is an issuer chargeback (split 16).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { newId, type Money } from '@app/core';
import { withTransaction, type Tx } from '@app/db';
import { useTestSchema, type TestDb } from '@app/test-support';
import { ensureChartOfAccounts, postEntries } from '@app/ledger';
import { executeReversal, requestReversal } from '../src/reversals.ts';
import { agent, balanceOf, run, wallet, type Wallet } from './helpers.ts';

const db = useTestSchema();
const CARD_SETTLEMENT = 'acc_card_settlement_usd';

const inTx = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
  run(() => withTransaction(fn, { isolation: 'serializable' }));

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

/** A posted card movement in 14's shape: ledger legs, the header, and the card_transactions row. */
async function cardMovement(
  db: TestDb,
  holder: Wallet,
  kind: 'force_capture' | 'refund',
  amountCents: number,
): Promise<{ refId: string }> {
  const cardId = newId('crd');
  await db.pool.query(
    `INSERT INTO cards (id, user_id, wallet_account_id, form, status, processor_token, brand,
                        last4, exp_month, exp_year, activated_at)
     VALUES ($1, $2, $3, 'virtual', 'active', $4, 'visa', '4242', 12, 2030, now())`,
    [cardId, holder.userId, holder.walletId, `ictok_${cardId.slice(4)}`],
  );
  const refId = newId('ref');
  const txnId = newId('txn');
  const purchase = kind === 'force_capture';
  await run(() =>
    withTransaction(
      async (tx) => {
        await postEntries(tx, {
          refId,
          legs: [
            { accountId: holder.walletId, direction: purchase ? 'debit' : 'credit', amountCents: amountCents as Money },
            { accountId: CARD_SETTLEMENT, direction: purchase ? 'credit' : 'debit', amountCents: amountCents as Money },
          ],
        });
        await tx.query(
          `INSERT INTO transactions (id, type, status, initiator_id, counterparty_id, amount_cents, currency, ref_id, note)
           VALUES ($1, $2, 'completed', $3, NULL, $4, 'USD', $5, 'Corner Shop')`,
          [txnId, purchase ? 'card_purchase' : 'refund', holder.userId, amountCents, refId],
        );
        await tx.query(
          `INSERT INTO card_transactions (id, card_id, user_id, kind, network_txn_id, amount_cents,
                                          wallet_cents, suspense_cents, txn_id, ref_id, merchant_name, merchant_mcc)
           VALUES ($1, $2, $3, $4, $5, $6, $6, 0, $7, $8, 'Corner Shop', '5411')`,
          [newId('ict'), cardId, holder.userId, kind, `ntx_${refId.slice(4)}`, amountCents, txnId, refId],
        );
      },
      { isolation: 'serializable' },
    ),
  );
  return { refId };
}

async function reversingEntries(refId: string): Promise<number> {
  const { rows } = await db.pool.query(`SELECT 1 FROM ledger_entries WHERE reverses_ref_id = $1`, [refId]);
  return rows.length;
}

describe('§6.7 card movements are not reversible through 10', () => {
  it.each(['full_reversal', 'partial_reversal', 'representment_restore'] as const)(
    '%s of a card purchase is refused and posts nothing',
    async (shape) => {
      const holder = await wallet(db, 10_000);
      const { refId } = await cardMovement(db, holder, 'force_capture', 2_500);
      const settlementBefore = await balanceOf(db, CARD_SETTLEMENT);
      const walletBefore = await balanceOf(db, holder.walletId);

      await expect(
        inTx((tx) =>
          requestReversal(tx, agent(), {
            shape,
            originalRefId: refId,
            ...(shape === 'partial_reversal' ? { amountCents: 1_000 as Money } : {}),
            reasonCode: 'agent_error',
          }),
        ),
      ).rejects.toMatchObject({
        code: 'original_not_reversible',
        httpStatus: 409,
        details: { use: 'card_chargeback' },
      });

      expect(await reversingEntries(refId)).toBe(0);
      expect(await balanceOf(db, CARD_SETTLEMENT)).toBe(settlementBefore);
      expect(await balanceOf(db, holder.walletId)).toBe(walletBefore);
      const { rows } = await db.pool.query(`SELECT 1 FROM reversal_requests WHERE original_ref_id = $1`, [refId]);
      expect(rows).toHaveLength(0);
    },
  );

  it('a card refund is refused too: any card movement, not only purchases', async () => {
    const holder = await wallet(db, 10_000);
    const { refId } = await cardMovement(db, holder, 'refund', 1_200);

    await expect(
      inTx((tx) =>
        requestReversal(tx, agent(), { shape: 'full_reversal', originalRefId: refId, reasonCode: 'agent_error' }),
      ),
    ).rejects.toMatchObject({ code: 'original_not_reversible', httpStatus: 409 });
    expect(await reversingEntries(refId)).toBe(0);
  });

  it('executeReversal refuses a request that names a card movement, however it was created', async () => {
    const holder = await wallet(db, 10_000);
    const { refId } = await cardMovement(db, holder, 'force_capture', 2_500);
    // A request written before this guard existed, or inserted directly as ingestChargeback does.
    const requestId = newId('rvr');
    await db.pool.query(
      `INSERT INTO reversal_requests
         (id, shape, original_ref_id, amount_cents, requires_approval, requested_by_agent_id,
          requested_by_scopes, expires_at, reason_code)
       VALUES ($1, 'full_reversal', $2, 2500, false, 'system:test', '{}', now() + interval '1 hour', 'x')`,
      [requestId, refId],
    );
    const settlementBefore = await balanceOf(db, CARD_SETTLEMENT);

    await expect(inTx((tx) => executeReversal(tx, requestId, { actorId: 'system:test' }))).rejects.toMatchObject({
      code: 'original_not_reversible',
      httpStatus: 409,
    });

    expect(await reversingEntries(refId)).toBe(0);
    expect(await balanceOf(db, CARD_SETTLEMENT)).toBe(settlementBefore);
    const { rows } = await db.pool.query<{ status: string }>(
      `SELECT status FROM reversal_requests WHERE id = $1`,
      [requestId],
    );
    expect(rows[0]?.status).toBe('pending_approval');
  });
});
