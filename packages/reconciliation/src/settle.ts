import type { Money } from '@app/core';
import type { Tx } from '@app/db';
import { postEntries, settleRef } from '@app/ledger';
import { enqueueEvent } from '@app/outbox';
import { closeExpectation } from './expectations.ts';
import { deriveReconRef } from './refs.ts';

export const SUSPENSE_ACCOUNT = 'acc_suspense_usd';
export const FUNDING_CLEARING = 'acc_funding_clearing_usd';
export const PAYOUT_CLEARING = 'acc_payout_clearing_usd';

/**
 * §6.4 layer 3 — the insert-BEFORE-post guard. ON CONFLICT DO NOTHING instead of
 * letting the PK violation abort: the pipeline applies many independent units and a
 * replayed unit must skip quietly, not poison its transaction. Returns false on replay.
 */
export async function claimPosting(
  tx: Tx,
  args: {
    refId: string;
    kind: 'settle' | 'suspense' | 'resolution';
    amountCents: Money;
    fileId?: string | undefined;
    recordId?: string | undefined;
    expectationId?: string | undefined;
    breakId?: string | undefined;
  },
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `INSERT INTO recon_postings (ref_id, kind, file_id, record_id, expectation_id, break_id, amount_cents)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (ref_id) DO NOTHING`,
    [
      args.refId, args.kind, args.fileId ?? null, args.recordId ?? null,
      args.expectationId ?? null, args.breakId ?? null, args.amountCents,
    ],
  );
  return (rowCount ?? 0) > 0;
}

export interface ExpectationRow {
  id: string;
  ref_id: string;
  clearing_account_id: string;
  rail: string;
  amount_cents: string;
  direction: 'inbound' | 'outbound';
}

/**
 * §6.5 via plan D2: settlement is 02's settleRef. It COMMUTES with 05's webhook
 * settle — whichever runs first appends the neutralize+settle legs under
 * `${ref}_settle`; the loser sees nothing open and posts nothing. Returns whether
 * THIS call actually posted.
 */
export async function settleExpectation(
  tx: Tx,
  exp: ExpectationRow,
  args: { fileId?: string | undefined; recordIds: string[]; pass: string },
): Promise<boolean> {
  const guardRef = deriveReconRef('settle', exp.ref_id);
  const fresh = await claimPosting(tx, {
    refId: guardRef,
    kind: 'settle',
    amountCents: Number(exp.amount_cents) as Money,
    fileId: args.fileId,
    recordId: args.recordIds[0],
    expectationId: exp.id,
  });
  const posted = fresh ? await settleRef(tx, exp.ref_id) : false;
  await closeExpectation(tx, {
    expectationId: exp.id,
    state: 'settled',
    closedByRecordId: args.recordIds[0],
  });
  // A late file explaining an already-open ledger-side break auto-resolves it (§6.3),
  // with the closing record stamped onto the break.
  await tx.query(
    `UPDATE recon_breaks
        SET state = 'auto_resolved', resolved_at = now(), version = version + 1,
            record_id = COALESCE(record_id, $2)
      WHERE expectation_id = $1
        AND classification IN ('stale_pending', 'unmatched_in_ledger')
        AND state IN ('open', 'assigned')`,
    [exp.id, args.recordIds[0] ?? null],
  );
  if (posted) {
    await enqueueEvent(tx, {
      type: 'recon.settlement.posted',
      aggregateId: exp.ref_id,
      payload: {
        refId: exp.ref_id,
        expectationId: exp.id,
        recordIds: args.recordIds,
        pass: args.pass,
        amountCents: Number(exp.amount_cents),
        clearingAccountId: exp.clearing_account_id,
      },
    });
  }
  return posted;
}

/**
 * §6.3 — the suspense posting, one shape for all three uses (unmatched cash, P2 fee,
 * mismatch delta). `cashDirection` is the direction MONEY actually moved: inbound
 * unexplained cash debits the clearing account and credits suspense; outbound the
 * mirror. All legs settled — suspense awaits a human, not a rail.
 */
export async function postSuspense(
  tx: Tx,
  args: {
    guardRef: string;
    amountCents: Money;
    cashDirection: 'inbound' | 'outbound';
    clearingAccountId: string;
    fileId?: string | undefined;
    recordId?: string | undefined;
    expectationId?: string | undefined;
    breakId?: string | undefined;
  },
): Promise<boolean> {
  const fresh = await claimPosting(tx, {
    refId: args.guardRef,
    kind: 'suspense',
    amountCents: args.amountCents,
    fileId: args.fileId,
    recordId: args.recordId,
    expectationId: args.expectationId,
    breakId: args.breakId,
  });
  if (!fresh) return false;
  const clearingSide = args.cashDirection === 'inbound' ? 'debit' : 'credit';
  const suspenseSide = args.cashDirection === 'inbound' ? 'credit' : 'debit';
  await postEntries(tx, {
    refId: args.guardRef,
    legs: [
      { accountId: args.clearingAccountId, direction: clearingSide, amountCents: args.amountCents },
      { accountId: SUSPENSE_ACCOUNT, direction: suspenseSide, amountCents: args.amountCents },
    ],
  });
  return true;
}
