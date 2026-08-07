import { type Money, newId } from '@app/core';
import type { Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { HoldExpiredError, HoldNotFoundError, HoldNotPendingError } from './errors.ts';
import { postEntries } from './post-entries.ts';
import type { Hold, HoldState } from './types.ts';

/** §6.7: a hold is always money on its way OUT, so its pending counterparty is fixed. */
const PAYOUT_CLEARING_BY_CURRENCY: Readonly<Record<string, string>> = {
  USD: 'acc_payout_clearing_usd',
};

/**
 * Reaching the `throw` means an `accounts` row carries a currency the chart of accounts has
 * no `payout_clearing` singleton for — an INVARIANT BREAK in migrations/seeding, never
 * client input. A plain Error is correct: it surfaces as a 500, and no 4xx would be honest.
 *
 * This replaces two review findings from Stage D: `placeHold` threw `HoldExpiredError`
 * (client-visible code `hold_expired`, a lie about what went wrong) for this case, and
 * `settleHold`/`releaseHold` fell back to `?? ''` — an empty counterparty id that would
 * travel into `postEntries` and surface as `AccountNotFoundError({ accountIds: [''] })`,
 * three frames from the actual cause.
 */
function payoutClearingFor(currency: string): string {
  const account = PAYOUT_CLEARING_BY_CURRENCY[currency.trim()];
  if (account === undefined) {
    throw new Error(
      `no payout_clearing singleton for currency "${currency.trim()}" — the chart of accounts is incomplete`,
    );
  }
  return account;
}

/** So a caller's arithmetic bug cannot park a user's money indefinitely. */
const MAX_HOLD_MS = 7 * 24 * 60 * 60 * 1000;

interface HoldRow {
  id: string;
  account_id: string;
  amount_cents: string;
  currency: string;
  state: HoldState;
  saga_id: string;
  place_ref_id: string;
  resolve_ref_id: string | null;
  expires_at: Date;
  created_at: Date;
}

function toHold(r: HoldRow): Hold {
  return {
    id: r.id,
    accountId: r.account_id,
    amountCents: Number(r.amount_cents) as Money,
    currency: r.currency.trim() as 'USD',
    state: r.state,
    sagaId: r.saga_id,
    placeRefId: r.place_ref_id,
    resolveRefId: r.resolve_ref_id,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
  };
}

/**
 * Derived, never caller-supplied. A caller that has lost its bookkeeping still cannot post a
 * resolution twice: the second attempt trips `RefIdAlreadyPostedError` under the row lock.
 */
const settleRef = (holdId: string): string => `ref_${holdId}_settle`;
const releaseRef = (holdId: string): string => `ref_${holdId}_release`;

async function lockHold(tx: Tx, holdId: string): Promise<HoldRow> {
  // FIRST statement of every one of the three functions. 05 retries after timeouts it cannot
  // distinguish from failures, so each call must branch on the state it finds under a lock
  // rather than on what it believed before it called.
  const { rows } = await tx.query<HoldRow>('SELECT * FROM holds WHERE id = $1 FOR UPDATE', [
    holdId,
  ]);
  const row = rows[0];
  if (row === undefined) throw new HoldNotFoundError(holdId);
  return row;
}

/**
 * Two `pending_settlement` legs: the wallet's `available` drops by the amount immediately
 * while `balance_cents` is untouched. That is M4 step 1 — "the money is now provably not
 * spendable twice" — and it is provable because the same FOR UPDATE + solvency path a
 * transfer uses ran on it.
 */
export async function placeHold(
  tx: Tx,
  args: { accountId: string; amountCents: Money; sagaId: string; expiresAt: Date },
): Promise<Hold> {
  // Idempotency first, before any validation that could reject a retry the ledger already
  // accepted: 05 retrying a successful placement must get the hold back, not an error.
  const existing = await tx.query<HoldRow>(
    'SELECT * FROM holds WHERE saga_id = $1 FOR UPDATE',
    [args.sagaId],
  );
  const found = existing.rows[0];
  if (found !== undefined) return toHold(found);

  // Bounds are checked against the DATABASE clock, not the app clock — a hold expiry
  // compared against a host clock is a cross-host skew bug that presents as money.
  const { rows: bounds } = await tx.query<{ too_early: boolean; too_late: boolean }>(
    `SELECT $1::timestamptz <= now()                        AS too_early,
            $1::timestamptz >  now() + ($2 || ' milliseconds')::interval AS too_late`,
    [args.expiresAt, String(MAX_HOLD_MS)],
  );
  if (bounds[0]?.too_early === true || bounds[0]?.too_late === true) {
    throw new HoldExpiredError();
  }

  const { rows: account } = await tx.query<{ currency: string }>(
    'SELECT currency FROM accounts WHERE id = $1',
    [args.accountId],
  );
  const currency = account[0]?.currency.trim() ?? 'USD';
  const counterparty = payoutClearingFor(currency);

  const holdId = newId('hld');
  const placeRefId = newId('ref');

  // postEntries runs the solvency assertion, so an unaffordable hold fails here rather than
  // leaving a holds row pointing at legs that were never written.
  await postEntries(tx, {
    refId: placeRefId,
    legs: [
      {
        accountId: args.accountId,
        direction: 'debit',
        amountCents: args.amountCents,
        state: 'pending_settlement',
      },
      {
        accountId: counterparty,
        direction: 'credit',
        amountCents: args.amountCents,
        state: 'pending_settlement',
      },
    ],
  });

  const { rows } = await tx.query<HoldRow>(
    `INSERT INTO holds (id, account_id, amount_cents, currency, state, saga_id,
                        place_ref_id, expires_at)
     VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7)
     RETURNING *`,
    [holdId, args.accountId, args.amountCents, currency, args.sagaId, placeRefId, args.expiresAt],
  );
  const inserted = rows[0];
  if (inserted === undefined) throw new Error('placeHold: INSERT returned no rows');

  await enqueueEvent(tx, {
    type: 'hold.placed',
    aggregateId: holdId,
    payload: {
      holdId,
      accountId: args.accountId,
      amountCents: args.amountCents,
      currency,
      sagaId: args.sagaId,
      expiresAt: args.expiresAt.toISOString(),
      refId: placeRefId,
      occurredAt: inserted.created_at.toISOString(),
    },
  });

  return toHold(inserted);
}

/**
 * FOUR legs, one refId, summing to zero — and four even when `counterpartyAccountId` IS
 * `payout_clearing`, with no short-circuit. A special case in the settle path is exactly the
 * kind of clever that costs a cent, and 11's reconciliation reading a uniform shape is worth
 * more than the ~440 bytes.
 */
export async function settleHold(
  tx: Tx,
  holdId: string,
  args: { counterpartyAccountId: string },
): Promise<void> {
  const hold = await lockHold(tx, holdId);

  if (hold.state === 'settled') return; // idempotent: 05 retried a call that already landed
  if (hold.state === 'released') throw new HoldNotPendingError(holdId, 'released');

  const counterparty = payoutClearingFor(hold.currency);
  const amountCents = Number(hold.amount_cents) as Money;
  const refId = settleRef(holdId);

  await postEntries(tx, {
    refId,
    legs: [
      // Neutralize the pending pair...
      {
        accountId: hold.account_id,
        direction: 'credit',
        amountCents,
        state: 'released',
      },
      { accountId: counterparty, direction: 'debit', amountCents, state: 'released' },
      // ...and move the money for real.
      { accountId: hold.account_id, direction: 'debit', amountCents },
      { accountId: args.counterpartyAccountId, direction: 'credit', amountCents },
    ],
  });

  // RETURNING resolved_at so the event carries the DATABASE clock, exactly as postEntries'
  // occurredAt does. §3.1 is explicit that timestamps come from the database, and an event
  // stamped from the app clock is the same cross-host skew bug in a different column.
  const { rows: resolved } = await tx.query<{ resolved_at: Date }>(
    `UPDATE holds SET state = 'settled', resolve_ref_id = $2, resolved_at = now()
      WHERE id = $1
      RETURNING resolved_at`,
    [holdId, refId],
  );
  const occurredAt = resolved[0]?.resolved_at;
  if (occurredAt === undefined) throw new Error('settleHold: UPDATE returned no rows');

  await enqueueEvent(tx, {
    type: 'hold.settled',
    aggregateId: holdId,
    payload: {
      holdId,
      accountId: hold.account_id,
      counterpartyAccountId: args.counterpartyAccountId,
      amountCents,
      currency: hold.currency.trim(),
      sagaId: hold.saga_id,
      refId,
      occurredAt: occurredAt.toISOString(),
    },
  });
}

/** Two `released` legs mirroring the placement. `balance_cents` never moved. */
export async function releaseHold(tx: Tx, holdId: string, reason: string): Promise<void> {
  const hold = await lockHold(tx, holdId);

  if (hold.state === 'released') return; // idempotent
  if (hold.state === 'settled') throw new HoldNotPendingError(holdId, 'settled');

  const counterparty = payoutClearingFor(hold.currency);
  const amountCents = Number(hold.amount_cents) as Money;
  const refId = releaseRef(holdId);

  await postEntries(tx, {
    refId,
    legs: [
      { accountId: hold.account_id, direction: 'credit', amountCents, state: 'released' },
      { accountId: counterparty, direction: 'debit', amountCents, state: 'released' },
    ],
  });

  const { rows: resolved } = await tx.query<{ resolved_at: Date }>(
    `UPDATE holds SET state = 'released', resolve_ref_id = $2, resolved_at = now(),
            release_reason = $3
      WHERE id = $1
      RETURNING resolved_at`,
    [holdId, refId, reason],
  );
  const occurredAt = resolved[0]?.resolved_at;
  if (occurredAt === undefined) throw new Error('releaseHold: UPDATE returned no rows');

  await enqueueEvent(tx, {
    type: 'hold.released',
    aggregateId: holdId,
    payload: {
      holdId,
      accountId: hold.account_id,
      amountCents,
      currency: hold.currency.trim(),
      sagaId: hold.saga_id,
      reason,
      refId,
      occurredAt: occurredAt.toISOString(),
    },
  });
}

/**
 * One batch of expired holds, claimed with `FOR UPDATE SKIP LOCKED`.
 *
 * SKIP LOCKED is what makes this and a concurrent `settleHold` non-competing: whoever takes
 * the row lock first wins, the loser simply does not see the row this tick, and
 * `releaseHold`'s own state check under FOR UPDATE is the second net. Releasing a hold whose
 * saga is still alive is NOT an error — 05 then gets `HoldNotPendingError('released')` from
 * `settleHold`, which is its signal to compensate rather than retry.
 */
export async function claimExpiredHolds(tx: Tx, limit = 100): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM holds
      WHERE state = 'pending' AND expires_at < now()   -- database clock, always
      ORDER BY expires_at
      LIMIT $1
        FOR UPDATE SKIP LOCKED`,
    [limit],
  );
  return rows.map((r) => r.id);
}
