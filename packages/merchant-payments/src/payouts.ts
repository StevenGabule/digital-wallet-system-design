/**
 * Split 07 §6.7 under plan D3 — the batch assembles, 05 orchestrates. `merchant_payouts` is
 * a PROJECTION of 05's saga: 07 contains no saga machine, no rail retry, no compensation.
 */
import { log, newId, type Money } from '@app/core';
import { query, withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { getBalance } from '@app/ledger';
import { getSaga, startPayoutSaga } from '@app/money-movement';

const CONSECUTIVE_FAILURE_BLOCK = 3;

function toBatchDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Idempotent per (merchant, batchDate): re-running the same day inserts nothing new. */
export async function runBatch(batchDate: Date): Promise<{ initiated: number; skipped: number; blocked: number }> {
  const date = toBatchDate(batchDate);
  const isMonday = new Date(`${date}T12:00:00Z`).getUTCDay() === 1;
  const { rows: merchants } = await query<{
    id: string;
    payout_account_id: string;
    payout_funding_source_id: string | null;
    payout_schedule: string;
    min_payout_cents: string;
    payout_blocked_reason: string | null;
  }>(
    `SELECT id, payout_account_id, payout_funding_source_id, payout_schedule,
            min_payout_cents::text AS min_payout_cents, payout_blocked_reason
       FROM merchants
      WHERE status = 'active' AND payout_account_id IS NOT NULL`,
  );

  let initiated = 0;
  let skipped = 0;
  let blocked = 0;
  for (const merchant of merchants) {
    if (merchant.payout_blocked_reason !== null || merchant.payout_funding_source_id === null) {
      blocked += 1;
      continue;
    }
    if (merchant.payout_schedule === 'manual' || (merchant.payout_schedule === 'weekly' && !isMonday)) {
      skipped += 1;
      continue;
    }
    // One live payout per merchant + batch idempotency, checked before any saga starts.
    const { rows: existing } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM merchant_payouts
        WHERE merchant_id = $1 AND (state IN ('pending','in_flight') OR batch_date = $2)`,
      [merchant.id, date],
    );
    if (Number(existing[0]?.n ?? 0) > 0) {
      skipped += 1;
      continue;
    }
    const balance = await getBalance(merchant.payout_account_id);
    const amount = Number(balance.availableCents);
    if (amount < Number(merchant.min_payout_cents)) {
      skipped += 1;
      continue;
    }

    // The saga reserves (places the hold on merchant_payout) inside ITS transaction (D3);
    // a placeholder row lands first so a crash between the two never double-starts.
    const payoutId = newId('pyo');
    try {
      await query(
        `INSERT INTO merchant_payouts (id, merchant_id, amount_cents, hold_id, saga_id,
           funding_source_id, batch_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [payoutId, merchant.id, amount, `pending:${payoutId}`, `pending:${payoutId}`,
         merchant.payout_funding_source_id, date],
      );
    } catch {
      skipped += 1; // unique backstop: another runner claimed this (merchant, date)
      continue;
    }
    let saga;
    try {
      saga = await startPayoutSaga({
        actorId: 'system:payout-batch',
        merchantPayoutAccountId: merchant.payout_account_id,
        fundingSourceId: merchant.payout_funding_source_id,
        amountCents: amount as Money,
        currency: 'USD',
      });
    } catch (e) {
      // A refund can shrink availability between getBalance and the saga's own hold.
      // Terminal-mark the placeholder so the one-live index frees up; retried tomorrow.
      await query(
        `UPDATE merchant_payouts SET state = 'failed', failure_code = 'start_failed', updated_at = now()
          WHERE id = $1 AND state = 'pending'`,
        [payoutId],
      );
      log.warn({ err: e, merchantId: merchant.id }, 'payout saga failed to start');
      skipped += 1;
      continue;
    }
    await withTransaction(async (tx) => {
      await tx.query(
        `UPDATE merchant_payouts SET saga_id = $2, hold_id = $3, state = 'pending', updated_at = now()
          WHERE id = $1`,
        [payoutId, saga.id, saga.holdId ?? `pending:${payoutId}`],
      );
      await enqueueEvent(tx, {
        type: 'merchant.payout.initiated',
        aggregateId: payoutId,
        payload: {
          payoutId,
          merchantId: merchant.id,
          amountCents: amount,
          holdId: saga.holdId,
          sagaId: saga.id,
        },
      });
    });
    initiated += 1;
  }
  return { initiated, skipped, blocked };
}

/** The projection sync: 05's terminal states onto `merchant_payouts.state` (§6.7 table). */
export async function syncPayoutStates(): Promise<{ changed: number }> {
  const { rows } = await query<{ id: string; merchant_id: string; owner_user_id: string; saga_id: string; state: string; amount_cents: string }>(
    `SELECT p.id, p.merchant_id, m.owner_user_id, p.saga_id, p.state, p.amount_cents::text AS amount_cents
       FROM merchant_payouts p JOIN merchants m ON m.id = p.merchant_id
      WHERE p.state IN ('pending','in_flight') AND p.saga_id LIKE 'sag\\_%'`,
  );
  let changed = 0;
  for (const payout of rows) {
    const saga = await getSaga(payout.saga_id);
    if (saga === null) continue;
    // Spec edge 11: needs_operator keeps the hold pinned — the payout STAYS in_flight
    // (the one-live index blocks a second payout) until the operator resolves the saga.
    const target =
      saga.status === 'settled'
        ? 'paid'
        : saga.status === 'failed'
          ? 'failed'
          : saga.status === 'returned'
            ? 'returned'
            : 'in_flight';
    if (target === payout.state) continue;
    changed += 1;

    await withTransaction(
      async (tx) => {
        await tx.query(
          `UPDATE merchant_payouts SET state = $2, failure_code = $3, updated_at = now() WHERE id = $1`,
          [payout.id, target, saga.railReturnCode ?? (target === 'failed' ? 'saga_failed' : null)],
        );
        if (target === 'paid') {
          await enqueueEvent(tx, {
            type: 'merchant.payout.paid',
            aggregateId: payout.id,
            payload: {
              payoutId: payout.id,
              merchantId: payout.merchant_id,
              // Split 09 (its plan D4): the notifier is ledger-blind — the subject rides here.
              ownerUserId: payout.owner_user_id,
              amountCents: Number(payout.amount_cents),
            },
          });
          return;
        }
        if (target === 'returned') {
          // §6.7: a rail return blocks payouts until a human clears it.
          await tx.query(
            `UPDATE merchants SET payout_blocked_reason = $2, updated_at = now() WHERE id = $1`,
            [payout.merchant_id, `rail_return:${saga.railReturnCode ?? 'unknown'}`],
          );
          await enqueueEvent(tx, {
            type: 'merchant.payout.returned',
            aggregateId: payout.id,
            payload: { payoutId: payout.id, returnCode: saga.railReturnCode },
          });
          await enqueueEvent(tx, {
            type: 'merchant.payout.blocked',
            aggregateId: payout.merchant_id,
            payload: { merchantId: payout.merchant_id, reason: `rail_return:${saga.railReturnCode ?? 'unknown'}` },
          });
          return;
        }
        if (target === 'failed') {
          await enqueueEvent(tx, {
            type: 'merchant.payout.failed',
            aggregateId: payout.id,
            payload: { payoutId: payout.id, failureCode: saga.railReturnCode ?? 'saga_failed' },
          });
          const { rows: recent } = await tx.query<{ state: string }>(
            `SELECT state FROM merchant_payouts WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT $2`,
            [payout.merchant_id, CONSECUTIVE_FAILURE_BLOCK],
          );
          if (
            recent.length === CONSECUTIVE_FAILURE_BLOCK &&
            recent.every((r) => r.state === 'failed')
          ) {
            await tx.query(
              `UPDATE merchants SET payout_blocked_reason = 'repeated_failure', updated_at = now() WHERE id = $1`,
              [payout.merchant_id],
            );
            await enqueueEvent(tx, {
              type: 'merchant.payout.blocked',
              aggregateId: payout.merchant_id,
              payload: { merchantId: payout.merchant_id, reason: 'repeated_failure' },
            });
          }
        }
      },
      { isolation: 'serializable' },
    );
  }
  return { changed };
}
