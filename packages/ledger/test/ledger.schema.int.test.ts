import { createHash } from 'node:crypto';
import { newId } from '@app/core';
import { ensureChartOfAccounts } from '@app/ledger';
import { useTestSchema } from '@app/test-support';
import type { PoolClient } from 'pg';
import { beforeEach, describe, expect, it } from 'vitest';

/** `restrict_violation` — what the immutability trigger RAISEs. Not 2F004, which is a
 *  SQL-routine class code and easy to reach for by mistake. */
const RESTRICT_VIOLATION = '23001';
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';

/**
 * §9.1 — the schema is the last line of defence, so it is tested directly rather than
 * through the functions that normally sit in front of it. Every assertion here is about what
 * the DATABASE refuses, not about what TypeScript refuses: the point is that a caller who
 * reaches `accounts` or `ledger_entries` without going through `@app/ledger` still cannot
 * corrupt the ledger.
 */

const db = useTestSchema();

/** `acc_` ids are caller-chosen here so the test can control shard vectors and uniqueness. */
async function openAccount(args: {
  id?: string;
  kind: string;
  ownerId?: string | null;
  currency?: string;
  balance?: bigint;
  pending?: bigint;
  status?: string;
}): Promise<string> {
  const id = args.id ?? newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency, balance_cents, pending_cents, status)
     VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 'active')::account_status)`,
    [
      id,
      args.kind,
      args.ownerId ?? null,
      args.currency ?? 'USD',
      (args.balance ?? 0n).toString(),
      (args.pending ?? 0n).toString(),
      args.status ?? null,
    ],
  );
  return id;
}

async function insertLeg(
  client: { query: (t: string, p?: unknown[]) => Promise<unknown> },
  args: {
    accountId: string;
    refId: string;
    direction: 'debit' | 'credit';
    amount: bigint;
    state?: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO ledger_entries
       (id, account_id, ref_id, direction, amount_cents, currency, state, account_shard)
     VALUES ($1, $2, $3, $4::entry_direction, $5, 'USD', $6::entry_state, shard_of($2))`,
    [
      newId('led'),
      args.accountId,
      args.refId,
      args.direction,
      args.amount.toString(),
      args.state ?? 'settled',
    ],
  );
}

/** A balanced two-leg posting, committed. Used as the fixture for the mutation tests. */
async function postBalancedPair(from: string, to: string, amount: bigint): Promise<string> {
  const refId = newId('ref');
  await inTransaction(async (client) => {
    await insertLeg(client, { accountId: from, refId, direction: 'debit', amount });
    await insertLeg(client, { accountId: to, refId, direction: 'credit', amount });
  });
  return refId;
}

/**
 * ROLLBACK on failure is not optional here. `client.release()` does not roll back, so a
 * helper that throws mid-transaction returns a connection to the pool with an aborted
 * transaction still open — and the next test to draw that connection fails with "current
 * transaction is aborted", nowhere near the actual cause. Cost me one confusing failure
 * already.
 */
async function inTransaction(
  fn: (client: PoolClient) => Promise<void>,
  opts: { expectCommitError?: boolean } = {},
): Promise<unknown> {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
    if (opts.expectCommitError === true) {
      const caught = await client.query('COMMIT').then(
        () => undefined,
        (e: unknown) => e,
      );
      await client.query('ROLLBACK').catch(() => undefined);
      return caught;
    }
    await client.query('COMMIT');
    return undefined;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

describe('§9.1 ledger schema', () => {
  let alice = '';
  let bob = '';

  beforeEach(async () => {
    // The migration seeds the chart of accounts, but useTestSchema TRUNCATEs every table
    // between tests — so from the second test onward the clearing accounts are gone and any
    // posting that touches one dies on a foreign key.
    await ensureChartOfAccounts(db.pool);
    alice = await openAccount({ kind: 'user_wallet', ownerId: newId('usr'), balance: 10_000n });
    bob = await openAccount({ kind: 'user_wallet', ownerId: newId('usr'), balance: 10_000n });
  });

  describe('immutability', () => {
    it('rejects UPDATE on ledger_entries, including on state', async () => {
      const refId = await postBalancedPair(alice, bob, 100n);
      // `state` specifically: it is the column that looks like a lifecycle and most invites
      // an UPDATE. The lifecycle is expressed by posting MORE entries.
      await expect(
        db.pool.query(`UPDATE ledger_entries SET state = 'released' WHERE ref_id = $1`, [refId]),
      ).rejects.toMatchObject({ code: RESTRICT_VIOLATION });
    });

    it('rejects DELETE on ledger_entries', async () => {
      const refId = await postBalancedPair(alice, bob, 100n);
      await expect(
        db.pool.query('DELETE FROM ledger_entries WHERE ref_id = $1', [refId]),
      ).rejects.toMatchObject({ code: RESTRICT_VIOLATION });
    });

    it('revokes UPDATE, DELETE and TRUNCATE from app_rw', async () => {
      // A trigger that raises is the loud net; the revoke is the belt. Both, because a
      // superuser test connection would sail past the grant and only meet the trigger.
      const { rows } = await db.pool.query<{ privilege_type: string }>(
        `SELECT privilege_type FROM information_schema.table_privileges
          WHERE grantee = 'app_rw' AND table_name = 'ledger_entries'
            AND table_schema = $1`,
        [db.schema],
      );
      const granted = rows.map((r) => r.privilege_type);
      expect(granted).toContain('SELECT');
      expect(granted).toContain('INSERT');
      expect(granted).not.toContain('UPDATE');
      expect(granted).not.toContain('DELETE');
      expect(granted).not.toContain('TRUNCATE');
    });
  });

  describe('balanced legs', () => {
    it('rejects an unbalanced ref_id at COMMIT and persists zero rows', async () => {
      const refId = newId('ref');
      const commitError = await inTransaction(
        async (client) => {
          await insertLeg(client, { accountId: alice, refId, direction: 'debit', amount: 100n });
          // One cent out. Each INSERT succeeds; the DEFERRED trigger vetoes at COMMIT — that
          // deferral is what lets a four-leg posting be assembled statement by statement.
          await insertLeg(client, { accountId: bob, refId, direction: 'credit', amount: 101n });
        },
        { expectCommitError: true },
      );
      expect(commitError).toMatchObject({ code: CHECK_VIOLATION });

      // The half-written posting must not survive. A trigger that fired but left rows would
      // be worse than no trigger: the ledger would be silently unbalanced.
      const { rows } = await db.pool.query('SELECT 1 FROM ledger_entries WHERE ref_id = $1', [
        refId,
      ]);
      expect(rows).toHaveLength(0);
    });

    it('accepts a balanced four-leg ref_id — the settleHold shape', async () => {
      const payoutClearing = 'acc_payout_clearing_usd';
      const refId = newId('ref');
      await inTransaction(async (client) => {
        // Neutralize the pending pair...
        await insertLeg(client, {
          accountId: alice,
          refId,
          direction: 'credit',
          amount: 500n,
          state: 'released',
        });
        await insertLeg(client, {
          accountId: payoutClearing,
          refId,
          direction: 'debit',
          amount: 500n,
          state: 'released',
        });
        // ...and move the money for real.
        await insertLeg(client, { accountId: alice, refId, direction: 'debit', amount: 500n });
        await insertLeg(client, { accountId: bob, refId, direction: 'credit', amount: 500n });
      });

      const { rows } = await db.pool.query<{ n: string; total: string }>(
        `SELECT count(*)::text AS n, COALESCE(SUM(signed_amount_cents), 0)::text AS total
           FROM ledger_entries WHERE ref_id = $1`,
        [refId],
      );
      expect(rows[0]?.n).toBe('4');
      expect(rows[0]?.total).toBe('0');
    });

    it('rejects a zero or negative amount_cents', async () => {
      const refId = newId('ref');
      await expect(
        insertLeg(db.pool, { accountId: alice, refId, direction: 'debit', amount: 0n }),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION });
      await expect(
        insertLeg(db.pool, { accountId: alice, refId, direction: 'debit', amount: -5n }),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    });

    it('derives signed_amount_cents from direction, not from the caller', async () => {
      const refId = await postBalancedPair(alice, bob, 250n);
      const { rows } = await db.pool.query<{ direction: string; signed: string }>(
        `SELECT direction, signed_amount_cents::text AS signed
           FROM ledger_entries WHERE ref_id = $1 ORDER BY direction::text`,
        [refId],
      );
      expect(rows).toEqual([
        { direction: 'credit', signed: '250' },
        { direction: 'debit', signed: '-250' },
      ]);
    });
  });

  describe('accounts constraints', () => {
    it('rejects an overdraft written directly to accounts', async () => {
      await expect(
        db.pool.query('UPDATE accounts SET balance_cents = -1 WHERE id = $1', [alice]),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    });

    it('rejects spending held money, even by direct write', async () => {
      // available = balance + LEAST(pending, 0). 10000 balance with -10000 pending is
      // exactly zero available; one more cent of balance removed is an overdraft.
      await db.pool.query('UPDATE accounts SET pending_cents = -10000 WHERE id = $1', [alice]);
      await expect(
        db.pool.query('UPDATE accounts SET balance_cents = 9999 WHERE id = $1', [alice]),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    });

    it('allows internal accounts to go negative', async () => {
      // A negative funding_clearing is "money credited to wallets the rail has not yet
      // delivered" — a number finance wants to see, not an error.
      await db.pool.query(`UPDATE accounts SET balance_cents = -5000 WHERE id = $1`, [
        'acc_funding_clearing_usd',
      ]);
      const { rows } = await db.pool.query<{ balance_cents: string }>(
        'SELECT balance_cents::text FROM accounts WHERE id = $1',
        ['acc_funding_clearing_usd'],
      );
      expect(rows[0]?.balance_cents).toBe('-5000');
    });

    it('enforces one wallet per user per currency', async () => {
      const owner = newId('usr');
      await openAccount({ kind: 'user_wallet', ownerId: owner });
      await expect(openAccount({ kind: 'user_wallet', ownerId: owner })).rejects.toMatchObject({
        code: UNIQUE_VIOLATION,
      });
    });

    it('enforces singleton internal accounts', async () => {
      await expect(
        openAccount({ id: 'acc_second_fee_revenue', kind: 'fee_revenue', ownerId: null }),
      ).rejects.toMatchObject({ code: UNIQUE_VIOLATION });
    });

    it('requires an owner for customer-facing kinds and forbids one for singletons', async () => {
      await expect(
        openAccount({ kind: 'user_wallet', ownerId: null }),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION });
      await expect(
        openAccount({ kind: 'suspense', ownerId: newId('usr') }),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    });

    it('seeds exactly the six USD internal singletons', async () => {
      // `ORDER BY kind` would sort by ENUM DECLARATION order, not alphabetically — the same
      // trap as `direction` above. Cast so the ordering is the obvious one.
      // Split 14 (its plan D3) added the fifth: card_settlement, owed to the card network.
      // Split 15 (its plan D4) added the sixth: interchange_revenue, earned as card issuer.
      const { rows } = await db.pool.query<{ id: string; kind: string }>(
        `SELECT id, kind::text FROM accounts WHERE owner_id IS NULL ORDER BY kind::text`,
      );
      expect(rows).toEqual([
        { id: 'acc_card_settlement_usd', kind: 'card_settlement' },
        { id: 'acc_fee_revenue_usd', kind: 'fee_revenue' },
        { id: 'acc_funding_clearing_usd', kind: 'funding_clearing' },
        { id: 'acc_interchange_revenue_usd', kind: 'interchange_revenue' },
        { id: 'acc_payout_clearing_usd', kind: 'payout_clearing' },
        { id: 'acc_suspense_usd', kind: 'suspense' },
      ]);
    });
  });

  describe('partitioning', () => {
    async function partitionNames(): Promise<string[]> {
      const { rows } = await db.pool.query<{ relname: string }>(
        `SELECT c.relname
           FROM pg_inherits i
           JOIN pg_class c   ON c.oid = i.inhrelid
           JOIN pg_class p   ON p.oid = i.inhparent
           JOIN pg_namespace n ON n.oid = p.relnamespace
          WHERE p.relname = 'ledger_entries' AND n.nspname = $1
          ORDER BY c.relname`,
        [db.schema],
      );
      return rows.map((r) => r.relname);
    }

    it('seeds the current month plus three', async () => {
      expect(await partitionNames()).toHaveLength(4);
    });

    it('carries BOTH triggers on every partition', async () => {
      // The two are attached differently and that difference is the trap: the immutability
      // trigger is declared on the partitioned parent and cloned by Postgres, while a
      // CONSTRAINT trigger is never cloned and must be created per partition. A partition
      // missing either is an append-only table that quietly is not one.
      for (const part of await partitionNames()) {
        const { rows } = await db.pool.query<{ tgname: string }>(
          `SELECT t.tgname FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relname = $1 AND n.nspname = $2 AND NOT t.tgisinternal
            ORDER BY t.tgname`,
          [part, db.schema],
        );
        const names = rows.map((r) => r.tgname);
        expect(names, `${part} is missing the immutability trigger`).toContain(
          'trg_ledger_entries_no_mutate',
        );
        expect(names, `${part} is missing the balanced-legs trigger`).toContain('trg_balanced');
      }
    });

    it('create_ledger_partition is idempotent', async () => {
      const before = await partitionNames();
      await db.pool.query(`SELECT create_ledger_partition(date_trunc('month', now())::date)`);
      await db.pool.query(`SELECT create_ledger_partition(date_trunc('month', now())::date)`);
      expect(await partitionNames()).toEqual(before);
    });

    it('fails loudly for a month with no partition — there is no DEFAULT', async () => {
      // A default partition turns "we forgot next month" into rows landing in the wrong
      // place, and then blocks creating the right partition without moving them.
      const refId = newId('ref');
      await expect(
        db.pool.query(
          `INSERT INTO ledger_entries
             (id, account_id, ref_id, direction, amount_cents, currency, state,
              account_shard, created_at)
           VALUES ($1, $2, $3, 'debit', 100, 'USD', 'settled', shard_of($2),
                   now() + interval '10 years')`,
          [newId('led'), alice, refId],
        ),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    });
  });

  describe('shard key', () => {
    /** The same computation §3.2 promises an offline resharding tool can do. */
    function shardOf(accountId: string): number {
      const hex = createHash('md5').update(accountId).digest('hex').slice(0, 8);
      return parseInt(hex, 16) & 1023;
    }

    it('matches an independent md5 implementation', async () => {
      // Deliberately NOT a frozen vector of DB output — that would only prove the DB agrees
      // with itself. Computing md5 here proves `shard_of` is the documented algorithm, which
      // is the actual §3.2 requirement: an offline tool must reach the same answer without a
      // database connection. Also catches a silent hash change under a Postgres upgrade.
      const ids = [
        'acc_funding_clearing_usd',
        'acc_fee_revenue_usd',
        'acc_payout_clearing_usd',
        'acc_suspense_usd',
        'acc_0000000000000000',
        'acc_zzzzzzzzzzzzzzzz',
      ];
      const { rows } = await db.pool.query<{ id: string; shard: number }>(
        `SELECT id, shard_of(id) AS shard FROM unnest($1::text[]) AS id`,
        [ids],
      );
      expect(rows).toHaveLength(ids.length);
      for (const row of rows) {
        expect(row.shard, `shard_of(${row.id})`).toBe(shardOf(row.id));
      }
    });

    it('stays inside 0..1023', async () => {
      const { rows } = await db.pool.query<{ lo: number; hi: number }>(
        `SELECT MIN(shard_of('acc_' || g))::int AS lo, MAX(shard_of('acc_' || g))::int AS hi
           FROM generate_series(1, 2000) AS g`,
      );
      expect(rows[0]?.lo).toBeGreaterThanOrEqual(0);
      expect(rows[0]?.hi).toBeLessThanOrEqual(1023);
    });

    it('populates shard on accounts and ledger_entries', async () => {
      const refId = await postBalancedPair(alice, bob, 100n);
      const { rows } = await db.pool.query<{ account_shard: number; expected: number }>(
        `SELECT e.account_shard, a.shard AS expected
           FROM ledger_entries e JOIN accounts a ON a.id = e.account_id
          WHERE e.ref_id = $1`,
        [refId],
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row.account_shard).toBe(row.expected);
    });
  });

  it('has no float-capable money column anywhere in the split', async () => {
    // Re-pinned when split 04 landed: ITS spec mandates smallint micro-deposit amounts
    // (1-99) and integer sim fees. The invariant is EXACT-INTEGER, never float/numeric —
    // width is each column's own call.
    const { rows } = await db.pool.query<{ table_name: string; column_name: string; dt: string }>(
      `SELECT table_name, column_name, data_type AS dt
         FROM information_schema.columns
        WHERE table_schema = $1 AND column_name LIKE '%\\_cents'
          AND data_type NOT IN ('bigint', 'integer', 'smallint')`,
      [db.schema],
    );
    expect(rows, `float-capable money columns: ${JSON.stringify(rows)}`).toEqual([]);
  });
});
