/**
 * Manifest R1's shared helpers, assigned to 02 and landed with split 05 (its first
 * consumer). Entries are INSERT-immutable in EVERY column, so a settlement or a
 * never-settled marker is expressed by APPENDING legs under the same ref_id:
 *
 *   settleRef        — neutralize the ref's open pending pair with `released` mirrors and
 *                      re-post the pair `settled`. `settleHold`'s exact 4-leg shape,
 *                      generalized to a ref whose pending legs were posted directly.
 *   releasePendingRef — the mirrors alone: "this will never settle, stop matching it."
 *                      Availability restores; no settled movement is invented.
 *
 * Both are idempotent: a ref with no OPEN pending legs (pending already neutralized by
 * released mirrors) is a no-op returning false, so 05's retries and 11's re-runs are safe.
 */
import type { Money } from '@app/core';
import type { Tx } from '@app/db';
import { RefIdAlreadyPostedError } from './errors.ts';
import { postEntries } from './post-entries.ts';
import type { Direction, Leg } from './types.ts';

// The shipped hold pattern, generalized: one POSTING per ref_id (postEntries' once-guard),
// so the settlement and the never-settled marker post under DERIVED refs — exactly how
// settleHold/releaseHold already derive theirs. The derivation doubles as idempotency: a
// retry collides on the derived ref and is absorbed.
const settleRefId = (refId: string): string => `${refId}_settle`;
const releaseRefId = (refId: string): string => `${refId}_release`;

interface PendingLegRow {
  account_id: string;
  direction: Direction;
  amount_cents: string;
  state: 'pending_settlement' | 'settled' | 'released';
}

/**
 * The ref's OPEN pending legs: pending legs whose released mirror has not been appended.
 * Netted per (account, direction): a pending debit is open until a released credit of the
 * same amount exists for that account.
 */
async function openPendingLegs(tx: Tx, refId: string): Promise<Leg[]> {
  // The whole ref FAMILY: mirrors posted by an earlier settle/release live under the
  // derived refs, and netting across them is what makes a second call a no-op instead of a
  // double-neutralization.
  const { rows } = await tx.query<PendingLegRow>(
    `SELECT account_id, direction, amount_cents::text AS amount_cents, state
       FROM ledger_entries
      WHERE ref_id IN ($1, $1 || '_settle', $1 || '_release')
        AND state IN ('pending_settlement', 'released')
      ORDER BY id`,
    [refId],
  );
  // Net signed pending+released per account: a released mirror is a real leg in the
  // opposite direction, so plain signed summation nets an open leg to zero when its mirror
  // exists and to ±amount when it does not.
  const net = new Map<string, bigint>();
  for (const row of rows) {
    const signed = (row.direction === 'credit' ? 1n : -1n) * BigInt(row.amount_cents);
    net.set(row.account_id, (net.get(row.account_id) ?? 0n) + signed);
  }
  const legs: Leg[] = [];
  for (const [accountId, amount] of net) {
    if (amount === 0n) continue;
    legs.push({
      accountId,
      direction: amount > 0n ? 'credit' : 'debit',
      amountCents: Number(amount > 0n ? amount : -amount) as Money,
      state: 'pending_settlement',
    });
  }
  return legs;
}

/** Post released mirrors + the settled re-post for every open pending leg. */
export async function settleRef(tx: Tx, refId: string): Promise<boolean> {
  const open = await openPendingLegs(tx, refId);
  if (open.length === 0) return false;
  const legs: Leg[] = [];
  for (const leg of open) {
    legs.push({
      accountId: leg.accountId,
      direction: leg.direction === 'credit' ? 'debit' : 'credit',
      amountCents: leg.amountCents,
      state: 'released',
    });
    legs.push({ accountId: leg.accountId, direction: leg.direction, amountCents: leg.amountCents });
  }
  try {
    await postEntries(tx, { refId: settleRefId(refId), legs });
  } catch (e) {
    if (e instanceof RefIdAlreadyPostedError) return false; // a concurrent retry won
    throw e;
  }
  return true;
}

/** Post the released mirrors only — the never-settled marker. */
export async function releasePendingRef(tx: Tx, refId: string): Promise<boolean> {
  const open = await openPendingLegs(tx, refId);
  if (open.length === 0) return false;
  const legs: Leg[] = open.map((leg) => ({
    accountId: leg.accountId,
    direction: leg.direction === 'credit' ? ('debit' as const) : ('credit' as const),
    amountCents: leg.amountCents,
    state: 'released' as const,
  }));
  try {
    await postEntries(tx, { refId: releaseRefId(refId), legs });
  } catch (e) {
    if (e instanceof RefIdAlreadyPostedError) return false;
    throw e;
  }
  return true;
}
