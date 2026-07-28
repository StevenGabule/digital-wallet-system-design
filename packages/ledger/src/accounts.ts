import { newId } from '@app/core';
import { query, type Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { AccountNotFoundError } from './errors.ts';
import { type Account, type AccountKind, type AccountStatus, availableCents } from './types.ts';

interface AccountRow {
  id: string;
  kind: AccountKind;
  owner_id: string | null;
  currency: string;
  balance_cents: string;
  pending_cents: string;
  status: AccountStatus;
  created_at: Date;
}

function toAccount(r: AccountRow): Account {
  return {
    id: r.id,
    kind: r.kind,
    ownerId: r.owner_id,
    currency: r.currency.trim() as 'USD',
    balanceCents: BigInt(r.balance_cents),
    pendingCents: BigInt(r.pending_cents),
    status: r.status,
    createdAt: r.created_at,
  };
}

const COLUMNS = 'id, kind, owner_id, currency, balance_cents, pending_cents, status, created_at';

/**
 * Idempotent on `(kind, ownerId, currency)` — 03 calls it on KYC approval, 07 for merchants,
 * and both will retry.
 *
 * `ON CONFLICT DO NOTHING` against `uq_accounts_owner_kind` rather than a check-then-insert:
 * two concurrent calls for one new user would both see "no account" and both insert, and the
 * loser would get a unique violation that reads like a bug rather than a race.
 */
export async function openAccount(
  tx: Tx,
  args: { kind: AccountKind; ownerId: string | null; currency: 'USD' },
): Promise<Account> {
  const inserted = await tx.query<AccountRow>(
    `INSERT INTO accounts (id, kind, owner_id, currency)
     VALUES ($1, $2::account_kind, $3, $4)
     ON CONFLICT DO NOTHING
     RETURNING ${COLUMNS}`,
    [newId('acc'), args.kind, args.ownerId, args.currency],
  );

  const created = inserted.rows[0];
  if (created !== undefined) {
    await enqueueEvent(tx, {
      type: 'account.opened',
      aggregateId: created.id,
      payload: {
        accountId: created.id,
        kind: created.kind,
        ownerId: created.owner_id,
        currency: created.currency.trim(),
        occurredAt: created.created_at.toISOString(),
      },
    });
    return toAccount(created);
  }

  // Lost the insert (or repeated it): read back the winner. Both partial indexes are covered
  // — owner-scoped accounts by owner, singletons by kind alone.
  const existing = await tx.query<AccountRow>(
    `SELECT ${COLUMNS} FROM accounts
      WHERE kind = $1::account_kind AND currency = $2
        AND (owner_id = $3 OR ($3::text IS NULL AND owner_id IS NULL))`,
    [args.kind, args.currency, args.ownerId],
  );
  const found = existing.rows[0];
  if (found === undefined) {
    // ON CONFLICT DO NOTHING swallowed a conflict on some OTHER constraint — surfacing it as
    // "not found" would be a lie, so make the surprise loud.
    throw new Error(
      `openAccount: insert conflicted but no ${args.kind}/${args.currency} account exists`,
    );
  }
  return toAccount(found);
}

export async function getAccount(accountId: string): Promise<Account | null> {
  const { rows } = await query<AccountRow>(`SELECT ${COLUMNS} FROM accounts WHERE id = $1`, [
    accountId,
  ]);
  const row = rows[0];
  return row === undefined ? null : toAccount(row);
}

/**
 * §4.5, pinned: no `tx`, so it opens its own connection and reads the **materialized row on
 * the primary**. Never a read replica, never Redis — N6 makes this endpoint strongly
 * consistent and a replica is by definition not.
 *
 * Split 12 owns the Redis cache and its transactional invalidation; when 12 lands this read
 * path is unchanged, because 12 wraps it rather than replacing it.
 *
 * Returns `bigint`, not `Money` (plan §3.4): `fee_revenue` and the clearing singletons are
 * running totals that only grow, and `Money.parse` throws above MONEY_MAX.
 */
export async function getBalance(
  accountId: string,
): Promise<{ availableCents: bigint; pendingCents: bigint }> {
  const { rows } = await query<{ balance_cents: string; pending_cents: string }>(
    'SELECT balance_cents, pending_cents FROM accounts WHERE id = $1',
    [accountId],
  );
  const row = rows[0];
  if (row === undefined) throw new AccountNotFoundError({ accountId });

  const balance = BigInt(row.balance_cents);
  const pending = BigInt(row.pending_cents);
  return { availableCents: availableCents(balance, pending), pendingCents: pending };
}

/**
 * GROUND TRUTH. Resums the entries, O(entries) — for tests and for 11's nightly drift job,
 * never on a request path.
 *
 * `accounts` is a cache with a strong guarantee; this is what the guarantee is checked
 * against. Any disagreement is an incident, not a metric (N1) — there is no tolerance band,
 * because there is no rounding.
 */
export async function resumAccount(
  accountId: string,
): Promise<{ balanceCents: bigint; pendingCents: bigint }> {
  const { rows } = await query<{ settled: string; pending: string }>(
    `SELECT COALESCE(SUM(signed_amount_cents) FILTER (WHERE state = 'settled'), 0)::text
              AS settled,
            COALESCE(SUM(signed_amount_cents)
                     FILTER (WHERE state IN ('pending_settlement','released')), 0)::text
              AS pending
       FROM ledger_entries WHERE account_id = $1`,
    [accountId],
  );
  return {
    balanceCents: BigInt(rows[0]?.settled ?? '0'),
    pendingCents: BigInt(rows[0]?.pending ?? '0'),
  };
}
