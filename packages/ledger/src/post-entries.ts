import { newId } from '@app/core';
import type { Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import {
  AccountNotActiveError,
  AccountNotFoundError,
  CurrencyMismatchError,
  DuplicateLegError,
  InsufficientFundsError,
  InvalidAmountError,
  NotInSerializableTransactionError,
  RefIdAlreadyPostedError,
  UnbalancedPostingError,
} from './errors.ts';
import { availableCents, isCustomerFacing, type AccountKind, type Leg } from './types.ts';

export interface PostingBalances {
  readonly balanceCents: bigint;
  readonly pendingCents: bigint;
}

/**
 * §4.3 pins the return as `Promise<void>`, but §6.3 step 4 has the balance UPDATE `RETURNING
 * balance_cents, pending_cents -- feeds newAvailableBalanceCents`. Returning them is the
 * cheap way to satisfy both: the values are already in hand, and the alternative is the
 * transfer endpoint issuing a second read of rows it just wrote. Additive — a caller that
 * ignores the result behaves exactly as the pinned signature describes.
 */
export type PostingResult = ReadonlyMap<string, PostingBalances>;

export interface PostEntriesArgs {
  refId: string;
  legs: Leg[];
  /**
   * Split 05 (R4/M9): stamped on EVERY leg of a compensating posting, pointing at the
   * ref_id it reverses. 10 and 11 traverse it. Optional and additive — absent means "not a
   * correction", exactly today's behavior.
   */
  reversesRefId?: string;
}

interface LockedAccount {
  id: string;
  kind: AccountKind;
  currency: string;
  status: string;
  balanceCents: bigint;
  pendingCents: bigint;
}

interface Delta {
  settled: bigint;
  pending: bigint;
}

/** `credit` is positive, `debit` negative. The DB derives the same sign independently. */
function signed(leg: Leg): bigint {
  const amount = BigInt(leg.amountCents);
  return leg.direction === 'credit' ? amount : -amount;
}

/**
 * Everything §4.3 promises is "enforced before the first INSERT" and needs no database:
 * leg count, positivity, zero-sum, and duplicate (account, direction, state).
 *
 * Deliberately runs before the lock is taken. These are caller bugs, and taking row locks to
 * discover one just holds them longer for everybody else.
 */
function validateShape(legs: Leg[]): void {
  if (legs.length < 2) {
    throw new UnbalancedPostingError({ legs: legs.length });
  }

  const seen = new Set<string>();
  let total = 0n;

  for (const leg of legs) {
    // Money's brand guarantees an integer in range; it does NOT guarantee positive, because
    // refund fee legs are legitimately negative elsewhere. Direction carries the sign here.
    if (!Number.isSafeInteger(leg.amountCents) || leg.amountCents <= 0) {
      throw new InvalidAmountError(undefined, { accountId: leg.accountId });
    }

    const key = `${leg.accountId}|${leg.direction}|${leg.state ?? 'settled'}`;
    if (seen.has(key)) {
      throw new DuplicateLegError({ accountId: leg.accountId, direction: leg.direction });
    }
    seen.add(key);

    total += signed(leg);
  }

  if (total !== 0n) {
    throw new UnbalancedPostingError({ sumCents: total.toString() });
  }
}

/** Per-account deltas, split by which materialized column they land in. */
function deltasByAccount(legs: Leg[]): Map<string, Delta> {
  const deltas = new Map<string, Delta>();
  for (const leg of legs) {
    const delta = deltas.get(leg.accountId) ?? { settled: 0n, pending: 0n };
    // `released` counts into pending as the negation of the pending leg it mirrors, which is
    // why pending_cents returns to zero with no sweep and no mutation.
    if ((leg.state ?? 'settled') === 'settled') delta.settled += signed(leg);
    else delta.pending += signed(leg);
    deltas.set(leg.accountId, delta);
  }
  return deltas;
}

/**
 * THE write path. Everything below runs inside one
 * `withTransaction(fn, { isolation: 'serializable' })`; the risk gate and recipient
 * resolution have already happened, outside it.
 *
 * Takes a `Tx` and nothing else, so split 12 can put it behind an SQS FIFO consumer per hot
 * account without touching this split — with the one caveat in `index.ts`'s docstring: the
 * caller must have established a `RequestContext`, because `enqueueEvent` reads the
 * correlation id from it.
 */
export async function postEntries(tx: Tx, args: PostEntriesArgs): Promise<PostingResult> {
  return postEntriesInternal(tx, args, { sortLocks: true });
}

/**
 * TEST-ONLY DOUBLE, deliberately not exported from `index.ts`.
 *
 * Models the NAIVE implementation §6.4 warns about: lock the sender, then lock the
 * recipient, one statement each, in caller order. `ledger.concurrency.int.test.ts` runs the
 * same concurrent load through it and asserts at least one `40P01` occurs — without that
 * negative control, the test showing sorted locking never deadlocks proves nothing, because
 * it would also pass if deadlocks were impossible here for an unrelated reason.
 *
 * One statement per id matters. A single `WHERE id = ANY(...)` acquires its locks inside one
 * statement, so the interleaving window is tiny and the cycle is rare even in caller order —
 * measured at zero deadlocks over 100 concurrent pairs. Sequential per-id locking is both
 * what a naive implementation actually looks like and what makes the contrast honest.
 */
export async function postEntriesUnsorted(
  tx: Tx,
  args: PostEntriesArgs,
): Promise<PostingResult> {
  return postEntriesInternal(tx, args, { sortLocks: false });
}

async function postEntriesInternal(
  tx: Tx,
  args: PostEntriesArgs,
  opts: { sortLocks: boolean },
): Promise<PostingResult> {
  // A posting that silently ran at READ COMMITTED is the bug this whole split exists to
  // prevent, and it is invisible without this assertion.
  if (tx.isolation !== 'serializable') throw new NotInSerializableTransactionError();

  const { refId, legs } = args;
  validateShape(legs);

  const distinctIds = [...new Set(legs.map((l) => l.accountId))];
  // ── 1. Lock every touched account row, in SORTED ID ORDER, in one statement.
  //
  // Sorted is the whole deadlock story. "Sender first, then recipient" makes two
  // opposite-direction transfers on one popular pair a lock cycle that Postgres resolves by
  // killing one with 40P01 — at 400 TPS the pair does not have to be unlucky, only popular.
  // Sorted, both transactions request the same row first; one waits, nobody cycles.
  //
  // LockRows sits above Sort in the plan, so rows are locked in emitted order.
  // `explain-lock-order` in the concurrency suite is the tripwire if that ever stops being
  // true; §6.4 names the fallback.
  const lockIds = opts.sortLocks ? [...distinctIds].sort() : distinctIds;

  const SELECT_COLUMNS = 'id, kind, currency, status, balance_cents, pending_cents';
  type LockedRow = {
    id: string;
    kind: AccountKind;
    currency: string;
    status: string;
    balance_cents: string;
    pending_cents: string;
  };

  let lockedRows: LockedRow[];
  if (opts.sortLocks) {
    const locked = await tx.query<LockedRow>(
      `SELECT ${SELECT_COLUMNS}
         FROM accounts
        WHERE id = ANY($1::text[])
        ORDER BY id
          FOR UPDATE`,
      [lockIds],
    );
    lockedRows = locked.rows;
  } else {
    // The naive shape, one statement per id — see postEntriesUnsorted's docstring.
    lockedRows = [];
    for (const id of lockIds) {
      const row = await tx.query<LockedRow>(
        `SELECT ${SELECT_COLUMNS} FROM accounts WHERE id = $1 FOR UPDATE`,
        [id],
      );
      lockedRows.push(...row.rows);
    }
  }

  const accounts = new Map<string, LockedAccount>(
    lockedRows.map((r) => [
      r.id,
      {
        id: r.id,
        kind: r.kind,
        currency: r.currency,
        status: r.status,
        balanceCents: BigInt(r.balance_cents),
        pendingCents: BigInt(r.pending_cents),
      },
    ]),
  );

  /**
   * Issued between the lock and the assertions, under the locks.
   *
   * `ledger_entries.ref_id` CANNOT carry a unique constraint — a refId legitimately spans two
   * to four legs — so this pre-check plus SSI is the whole mechanism. For two postings that
   * share a refId AND an account, the row locks above already serialize them. For two that
   * share a refId but touch DISJOINT accounts, the locks do nothing and SERIALIZABLE is
   * carrying it: this read takes a predicate lock on the ref_id index range, a concurrent
   * insert into that range conflicts, one side gets 40001, and its retry finds the row and
   * raises RefIdAlreadyPostedError. That path is proven by
   * `ledger.concurrency.int.test.ts::concurrent postings sharing a refId`, because it is
   * exactly the kind of guarantee that quietly disappears if someone "optimises" the
   * isolation level.
   */
  const existing = await tx.query('SELECT 1 FROM ledger_entries WHERE ref_id = $1 LIMIT 1', [
    refId,
  ]);
  if (existing.rows.length > 0) throw new RefIdAlreadyPostedError(refId);

  // ── 2. Assert, inside the transaction, against the LOCKED rows.
  if (accounts.size !== distinctIds.length) {
    const missing = distinctIds.filter((id) => !accounts.has(id));
    throw new AccountNotFoundError({ accountIds: missing });
  }

  for (const account of accounts.values()) {
    if (account.status === 'active') continue;
    // Split 10 (its plan D2, §6.7): frozen blocks only PLAIN DEBITS. Inbound credits pass
    // (the sender's funds are not in question) and a group carrying reversesRefId is by
    // definition a platform correction — a freeze never blocks the platform from
    // correcting itself. 'closed' still blocks everything. The 0016 trigger duplicates
    // this rule at the row layer, where no application bug can skip it.
    if (account.status === 'frozen') {
      const debitsThisAccount = args.legs.some(
        (l) => l.accountId === account.id && l.direction === 'debit',
      );
      if (!debitsThisAccount || args.reversesRefId !== undefined) continue;
    }
    throw new AccountNotActiveError({ accountId: account.id, status: account.status });
  }

  const currencies = new Set([...accounts.values()].map((a) => a.currency.trim()));
  if (currencies.size !== 1) {
    throw new CurrencyMismatchError({ currencies: [...currencies] });
  }
  const currency = [...currencies][0] ?? 'USD';

  const deltas = deltasByAccount(legs);
  for (const [accountId, delta] of deltas) {
    const account = accounts.get(accountId);
    if (account === undefined) continue; // unreachable: covered by the size check above
    if (!isCustomerFacing(account.kind)) continue;

    const postBalance = account.balanceCents + delta.settled;
    const postPending = account.pendingCents + delta.pending;
    // Expressed as POST-STATE available >= 0, not "available >= amount". Identical
    // arithmetic to chk_accounts_no_overdraft by construction, so the application check and
    // the database constraint can never disagree about the edge case.
    if (postBalance < 0n || availableCents(postBalance, postPending) < 0n) {
      throw new InsufficientFundsError({
        accountId,
        availableCents: availableCents(account.balanceCents, account.pendingCents).toString(),
        requestedCents: (-delta.settled).toString(),
      });
    }
  }

  // ── 3. Entries. One multi-row INSERT; the DEFERRED balanced-legs trigger fires at COMMIT,
  //       after every leg of this refId exists.
  const values: string[] = [];
  const params: unknown[] = [refId, currency, args.reversesRefId ?? null];
  for (const leg of legs) {
    const base = params.length;
    values.push(
      `($${base + 1}, $${base + 2}, $1, $${base + 3}::entry_direction, $${base + 4},` +
        ` $2, $${base + 5}::entry_state, shard_of($${base + 2}), $3)`,
    );
    params.push(newId('led'), leg.accountId, leg.direction, leg.amountCents, leg.state ?? 'settled');
  }

  const inserted = await tx.query<{ created_at: Date }>(
    `INSERT INTO ledger_entries
       (id, account_id, ref_id, direction, amount_cents, currency, state, account_shard,
        reverses_ref_id)
     VALUES ${values.join(', ')}
     RETURNING created_at`,
    params,
  );
  // Transaction START time (now() = transaction_timestamp()), not commit time — the same
  // value every leg of this posting carries.
  const occurredAt = inserted.rows[0]?.created_at;
  if (occurredAt === undefined) {
    // Unreachable: validateShape guarantees at least two legs, so RETURNING yields rows.
    // Throwing beats defaulting — an epoch-0 `occurredAt` in a domain event is a silently
    // wrong fact that every downstream consumer would carry forward.
    throw new Error('postEntries: INSERT returned no rows');
  }

  // ── 4. Balance cache. SAME TRANSACTION, never after, and in the same sorted order as the
  //       locks so this cannot introduce a cycle the locking step avoided.
  //
  //       This is the non-negotiable: there is no window — not a microsecond — in which
  //       entries exist and the cache disagrees. Any design where a projector updates
  //       balances from the outbox has a window, and a window is drift.
  const result = new Map<string, PostingBalances>();
  for (const accountId of lockIds) {
    const delta = deltas.get(accountId);
    if (delta === undefined) continue;
    const updated = await tx.query<{ balance_cents: string; pending_cents: string }>(
      `UPDATE accounts
          SET balance_cents = balance_cents + $2,
              pending_cents = pending_cents + $3,
              updated_at    = now()
        WHERE id = $1
        RETURNING balance_cents, pending_cents`,
      [accountId, delta.settled.toString(), delta.pending.toString()],
    );
    const row = updated.rows[0];
    if (row !== undefined) {
      result.set(accountId, {
        balanceCents: BigInt(row.balance_cents),
        pendingCents: BigInt(row.pending_cents),
      });
    }
  }

  // ── 5. Outbox, still the same transaction. The mechanical fact — 11's reconciliation and
  //       13's audit trail want every movement regardless of what caused it. The domain fact
  //       (transfer.completed) is a separate event emitted by the caller.
  await enqueueEvent(tx, {
    type: 'ledger.posted',
    aggregateId: refId,
    payload: {
      refId,
      currency,
      legs: legs.map((l) => ({
        accountId: l.accountId,
        direction: l.direction,
        amountCents: l.amountCents,
        state: l.state ?? 'settled',
      })),
      occurredAt: occurredAt.toISOString(),
    },
  });

  return result;
}
