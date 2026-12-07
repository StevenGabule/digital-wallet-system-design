import { newId, type Money } from '@app/core';
import type { Tx } from '@app/db';
import { RailReferenceConflict, type ExpectationRail } from './types.ts';

/**
 * §4.1 — records that a ledger ref_id has legs in pending_settlement awaiting a named
 * rail. MUST run inside the same withTransaction() that posts those legs (05's
 * post_pending step — plan D3). Unique on refId: a retried saga step returns the
 * existing row instead of creating a second.
 */
export async function recordExpectation(
  tx: Tx,
  e: {
    refId: string;
    clearingAccountId: string;
    rail: ExpectationRail;
    direction: 'inbound' | 'outbound';
    amountCents: Money;
    counterpartyRef?: string | undefined;
    railReference?: string | undefined; // known already when the rail call preceded the posting
    batchReference?: string | undefined;
    initiatedAt?: Date | undefined;
    expectedBy: Date;
  },
): Promise<{ expectationId: string }> {
  const id = newId('exp');
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO settlement_expectations
       (id, ref_id, clearing_account_id, rail, rail_reference, batch_reference, direction,
        amount_cents, currency, counterparty_ref, initiated_at, expected_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'USD', $9, COALESCE($10, now()), $11)
     ON CONFLICT (ref_id) DO NOTHING
     RETURNING id`,
    [
      id, e.refId, e.clearingAccountId, e.rail, e.railReference ?? null,
      e.batchReference ?? null, e.direction, e.amountCents, e.counterpartyRef ?? null,
      e.initiatedAt ?? null, e.expectedBy,
    ],
  );
  if (rows[0] !== undefined) return { expectationId: rows[0].id };
  const { rows: existing } = await tx.query<{ id: string }>(
    `SELECT id FROM settlement_expectations WHERE ref_id = $1`,
    [e.refId],
  );
  return { expectationId: (existing[0] as { id: string }).id };
}

/**
 * §4.1 — attaches the rail's own reference once the external call has returned it.
 * Idempotent on the same value; a DIFFERENT value is a wiring bug and throws.
 * (05's shipped saga knows the reference before post_pending runs, so production
 * passes it straight into recordExpectation; this exists for flows that learn the
 * reference late.)
 */
export async function attachRailReference(
  tx: Tx,
  args: { refId: string; railReference: string },
): Promise<void> {
  const { rows } = await tx.query<{ rail_reference: string | null }>(
    `SELECT rail_reference FROM settlement_expectations WHERE ref_id = $1 FOR UPDATE`,
    [args.refId],
  );
  const current = rows[0];
  if (current === undefined) return; // no expectation recorded — nothing to attach to
  if (current.rail_reference === null) {
    await tx.query(
      `UPDATE settlement_expectations SET rail_reference = $2 WHERE ref_id = $1`,
      [args.refId, args.railReference],
    );
    return;
  }
  if (current.rail_reference !== args.railReference) {
    throw new RailReferenceConflict(args.refId, current.rail_reference, args.railReference);
  }
}

/** Close an expectation. Only 'open' rows transition; a replay is a no-op. */
export async function closeExpectation(
  tx: Tx,
  args: {
    expectationId: string;
    state: 'settled' | 'returned' | 'written_off';
    closedByRecordId?: string | undefined;
  },
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE settlement_expectations
        SET state = $2, closed_at = now(), closed_by_record_id = COALESCE($3, closed_by_record_id)
      WHERE id = $1 AND state = 'open'`,
    [args.expectationId, args.state, args.closedByRecordId ?? null],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * True when the ref family (ref, ref_settle, ref_release) still has a nonzero pending
 * position on some account — i.e. 05 has neither settled nor released it yet. Used to
 * keep unmatched_in_ledger / stale_pending breaks from firing on movements the webhook
 * path already explained.
 */
/**
 * An expectation whose ledger family 05 already settled or released is EXPLAINED, not
 * broken — close it instead of opening ledger-side break noise. Returns true when the
 * family was closed (and the expectation with it).
 */
export async function closeIfFamilyClosed(
  tx: Tx,
  exp: { id: string; refId: string },
): Promise<boolean> {
  if (await refStillPending(tx, exp.refId)) return false;
  const { rows } = await tx.query<{ settled: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM ledger_entries WHERE ref_id = $1 || '_settle' AND state = 'settled'
     ) AS settled`,
    [exp.refId],
  );
  await closeExpectation(tx, {
    expectationId: exp.id,
    state: rows[0]?.settled === true ? 'settled' : 'returned',
  });
  return true;
}

export async function refStillPending(tx: Tx, refId: string): Promise<boolean> {
  const { rows } = await tx.query<{ open: boolean }>(
    `SELECT EXISTS (
       SELECT account_id FROM ledger_entries
        WHERE ref_id IN ($1, $1 || '_settle', $1 || '_release')
          AND state IN ('pending_settlement', 'released')
        GROUP BY account_id
       HAVING SUM(signed_amount_cents) <> 0
     ) AS open`,
    [refId],
  );
  return rows[0]?.open === true;
}
