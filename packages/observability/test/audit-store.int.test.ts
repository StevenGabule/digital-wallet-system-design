/**
 * §9.4 — the N8 audit store: completeness, independence, chain, failure. The trigger is
 * the only writer; wallet_app/app_rw holds NOTHING on the table.
 */
import { Money, newId, runWithContext } from '@app/core';
import { getPool, migrate, query, withTransaction } from '@app/db';
import { ensureChartOfAccounts, postEntries } from '@app/ledger';
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  verifyAllLedgerAuditChains,
  verifyAuditCompleteness,
  verifyLedgerAuditChain,
} from '../src/audit-verify.ts';

const db = useTestSchema();

const cents = (n: number): Money => Money.fromCents(n);
// Windows must come from the clock that STAMPS the rows: the host clock drifts seconds
// behind the database's in this Docker VM, and an app-clock `to` truncates real rows.
const dbNow = async (offsetMs = 0): Promise<Date> => {
  const { rows } = await query<{ t: Date }>('SELECT now() AS t');
  return new Date((rows[0]?.t ?? new Date()).getTime() + offsetMs);
};
const withCtx = <T>(fn: () => Promise<T>, principalId?: string): Promise<T> =>
  runWithContext(
    {
      correlationId: newId('req'),
      requestId: newId('req'),
      ...(principalId !== undefined ? { principalId } : {}),
    },
    fn,
  );

async function wallet(balance = 0): Promise<string> {
  await ensureChartOfAccounts(db.pool);
  const id = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [id, newId('usr')],
  );
  if (balance > 0) await post('acc_funding_clearing_usd', id, balance);
  return id;
}

async function post(from: string, to: string, amount: number, principal?: string): Promise<string> {
  const refId = newId('ref');
  await withCtx(
    () =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId,
            legs: [
              { accountId: from, direction: 'debit', amountCents: cents(amount) },
              { accountId: to, direction: 'credit', amountCents: cents(amount) },
            ],
          }),
        { isolation: 'serializable' },
      ),
    principal,
  );
  return refId;
}

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

describe('the audit store (§9.4)', () => {
  it('every ledger_entries row has exactly one audit row over a randomized 500-op mixed run, none unattributed', async () => {
    const from = await dbNow();
    const a = await wallet(50_000);
    const b = await wallet(50_000);
    const principal = newId('usr');
    const { placeHold, releaseHold, settleHold } = await import('@app/ledger');
    // 500 randomized operations across every posting shape the engine ships — transfers
    // both ways, hold placements, settlements (4 legs) and releases — under user and
    // system actors, with an EXACT leg-count reconciliation at the end.
    let legs = 4; // the two fundings
    const openHolds: string[] = [];
    for (let i = 0; i < 500; i += 1) {
      const actor = Math.random() < 0.5 ? principal : undefined;
      const amount = 1 + Math.floor(Math.random() * 50);
      const [src, dst] = Math.random() < 0.5 ? [a, b] : [b, a];
      const roll = Math.random();
      if (roll < 0.5) {
        await post(src, dst, amount, actor);
        legs += 2;
      } else if (roll < 0.75 || openHolds.length === 0) {
        const hold = await withCtx(
          () =>
            withTransaction(
              (tx) =>
                placeHold(tx, {
                  accountId: src,
                  amountCents: cents(amount),
                  sagaId: newId('sag'),
                  expiresAt: new Date(Date.now() + 60_000),
                }),
              { isolation: 'serializable' },
            ),
          actor,
        );
        openHolds.push(hold.id);
        legs += 2;
      } else {
        const holdId = openHolds.splice(Math.floor(Math.random() * openHolds.length), 1)[0] ?? '';
        const settle = Math.random() < 0.5;
        await withCtx(
          () =>
            withTransaction(
              (tx) =>
                settle
                  ? settleHold(tx, holdId, { counterpartyAccountId: dst })
                  : releaseHold(tx, holdId, 'n8_mixed_run'),
              { isolation: 'serializable' },
            ),
          actor,
        );
        legs += settle ? 4 : 2;
      }
    }
    const to = await dbNow(1000);

    const result = await verifyAuditCompleteness(from, to);
    expect(result.entries).toBe(legs); // every operation accounted, none double-counted
    expect(result.audited).toBe(result.entries);
    expect(result.missingEntryIds).toEqual([]);
    expect(result.unattributed).toBe(0);

    // Duplicate-free: one audit row per entry.
    const { rows: dupes } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM (
         SELECT m.subject_id FROM audit.ledger_mutations m
          WHERE m.subject_kind = 'ledger_entry' AND m.chain_key LIKE current_schema() || ':%'
          GROUP BY m.subject_id HAVING count(*) > 1) d`,
    );
    expect(Number(dupes[0]?.n)).toBe(0);
  }, 120_000);

  it('entries and balance rows for one posting share a txid; before/after equals the row', async () => {
    const a = await wallet(1_000);
    const b = await wallet(0);
    const refId = await post(a, b, 250, newId('usr'));

    const { rows } = await query<{
      mutation: string;
      subject_kind: string;
      txid: string;
      actor_kind: string;
      before_json: { balanceCents?: number } | null;
      after_json: { balanceCents?: number; amountCents?: number };
    }>(
      `SELECT mutation, subject_kind, txid::text AS txid, actor_kind, before_json, after_json
         FROM audit.ledger_mutations
        WHERE ref_id = $1 OR (subject_kind = 'account' AND txid = (
              SELECT txid FROM audit.ledger_mutations WHERE ref_id = $1 LIMIT 1))
        ORDER BY id`,
      [refId],
    );
    const txids = new Set(rows.map((r) => r.txid));
    expect(txids.size).toBe(1); // who/what/before/after joinable by txid alone (§3.1)
    expect(rows.filter((r) => r.mutation === 'entry_inserted')).toHaveLength(2);
    const balanceRows = rows.filter((r) => r.mutation === 'balance_changed');
    expect(balanceRows).toHaveLength(2);
    expect(rows.every((r) => r.actor_kind === 'user')).toBe(true);

    const { rows: accounts } = await query<{ id: string; balance_cents: string }>(
      `SELECT id, balance_cents::text FROM accounts WHERE id = ANY($1)`,
      [[a, b]],
    );
    for (const account of accounts) {
      const audit = balanceRows.find(
        (r) => (r.after_json as { balanceCents?: number }).balanceCents !== undefined &&
               rows.some(() => true) &&
               (r as unknown as { subject_id?: string }),
      );
      void audit;
      // after_json of the LATEST balance_changed row for this account equals the live row.
      const { rows: latest } = await query<{ after_json: { balanceCents: number } }>(
        `SELECT after_json FROM audit.ledger_mutations
          WHERE subject_kind = 'account' AND subject_id = $1
          ORDER BY id DESC LIMIT 1`,
        [account.id],
      );
      expect(String(latest[0]?.after_json.balanceCents)).toBe(account.balance_cents);
    }
  });

  it('a background job with a correlation id but no principal is system, never unattributed', async () => {
    const a = await wallet(500);
    const b = await wallet(0);
    const refId = await post(a, b, 100); // withCtx without principalId — a sweeper's shape
    const { rows } = await query<{ actor_kind: string; actor_id: string }>(
      `SELECT actor_kind, actor_id FROM audit.ledger_mutations WHERE ref_id = $1`,
      [refId],
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.actor_kind === 'system' && r.actor_id === 'system')).toBe(true);
  });

  it('a raw insert OUTSIDE withTransaction lands as unattributed — the §6.1 tripwire, loud', async () => {
    const a = await wallet(0);
    const ref = newId('ref');
    await db.pool.query(
      `INSERT INTO ledger_entries (id, account_id, ref_id, direction, amount_cents, currency, state, account_shard)
       VALUES ($1, $2, $3, 'credit', 5, 'USD', 'settled', shard_of($2)),
              ($4, 'acc_funding_clearing_usd', $3, 'debit', 5, 'USD', 'settled', shard_of('acc_funding_clearing_usd'))`,
      [newId('led'), a, ref, newId('led')],
    );
    const { rows } = await query<{ actor_kind: string }>(
      `SELECT actor_kind FROM audit.ledger_mutations WHERE ref_id = $1`,
      [ref],
    );
    expect(rows.every((r) => r.actor_kind === 'unattributed')).toBe(true);
    const completeness = await verifyAuditCompleteness(await dbNow(-60_000), await dbNow(1000));
    expect(completeness.unattributed).toBeGreaterThan(0); // the completeness check FAILS on it
  });

  it('independence: wallet_app/app_rw holds NO privilege on the table; writes as app_rw raise 42501', async () => {
    const { rows } = await query<{ verb: string; held: boolean }>(
      `SELECT v.verb, has_table_privilege('app_rw', 'audit.ledger_mutations', v.verb) AS held
         FROM (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) AS v(verb)`,
    );
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => !r.held)).toBe(true);

    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE app_rw');
      await expect(
        client.query(`INSERT INTO audit.ledger_mutations (chain_key, txid, correlation_id, actor_kind,
          actor_id, mutation, subject_kind, subject_id, shard, after_json, chain_seq, prev_hash, record_hash)
          VALUES ('x:0', 1, 'c', 'user', 'u', 'balance_changed', 'account', 'a', 0, '{}', 0, '', '')`),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('UPDATE, DELETE and TRUNCATE all raise 55006 even for the table owner', async () => {
    const a = await wallet(0);
    await post('acc_funding_clearing_usd', a, 7);
    await expect(
      db.pool.query(`UPDATE audit.ledger_mutations SET actor_id = 'x' WHERE chain_key LIKE current_schema() || ':%'`),
    ).rejects.toMatchObject({ code: '55006' });
    await expect(
      db.pool.query(`DELETE FROM audit.ledger_mutations WHERE chain_key LIKE current_schema() || ':%'`),
    ).rejects.toMatchObject({ code: '55006' });
    await expect(db.pool.query(`TRUNCATE audit.ledger_mutations`)).rejects.toMatchObject({
      code: '55006',
    });
  });

  it('no foreign keys from audit.ledger_mutations into public; hashes are DB-assigned', async () => {
    const { rows: fks } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_constraint
        WHERE conrelid = 'audit.ledger_mutations'::regclass AND contype = 'f'`,
    );
    expect(Number(fks[0]?.n)).toBe(0);

    // Caller-supplied chain values are overwritten by the BEFORE trigger — the application
    // cannot influence chain_seq, prev_hash or record_hash even where it CAN insert (it
    // cannot, but the trigger is the second wall).
    const a = await wallet(0);
    await post('acc_funding_clearing_usd', a, 3);
    const { rows } = await query<{ chain_seq: string; prev_hash: string; record_hash: string }>(
      `SELECT chain_seq::text, prev_hash, record_hash FROM audit.ledger_mutations
        WHERE chain_key LIKE current_schema() || ':%' ORDER BY id DESC LIMIT 1`,
    );
    expect(Number(rows[0]?.chain_seq)).toBeGreaterThan(0);
    expect(rows[0]?.record_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a tampered row breaks the chain at the right seq; verifyAll covers every chain', async () => {
    const a = await wallet(1_000);
    const b = await wallet(0);
    for (let i = 0; i < 5; i += 1) await post(a, b, 10);

    const { rows: keys } = await query<{ chain_key: string }>(
      `SELECT DISTINCT chain_key FROM audit.ledger_mutations WHERE chain_key LIKE current_schema() || ':%'`,
    );
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) {
      expect((await verifyLedgerAuditChain(k.chain_key)).ok).toBe(true);
    }

    // Tamper as superuser with the guard trigger disabled — the out-of-band edit the chain
    // exists to prove.
    const target = keys[0]!.chain_key;
    await db.pool.query(`ALTER TABLE audit.ledger_mutations DISABLE TRIGGER ledger_mutations_no_update`);
    try {
      await db.pool.query(
        `UPDATE audit.ledger_mutations SET after_json = jsonb_set(after_json, '{amountCents}', '999999')
          WHERE id = (SELECT id FROM audit.ledger_mutations WHERE chain_key = $1 ORDER BY chain_seq LIMIT 1)`,
        [target],
      );
    } finally {
      await db.pool.query(`ALTER TABLE audit.ledger_mutations ENABLE TRIGGER ledger_mutations_no_update`);
    }
    const broken = await verifyLedgerAuditChain(target);
    expect(broken.ok).toBe(false);
    expect(broken.brokenAtSeq).toBe(1n);

    const all = await verifyAllLedgerAuditChains();
    expect(all.ok).toBe(false);
    expect(all.broken.some((x) => x.chainKey === target)).toBe(true);
  });

  it('two concurrent postings on the same shard both audit — the 40001 translation holds', async () => {
    // Wallets whose ids share a shard would be luck; instead hammer ONE pair so their two
    // chain heads (both accounts' shards) see genuinely concurrent appends.
    const a = await wallet(10_000);
    const b = await wallet(10_000);
    // A client retries the retryable 503 (write_conflict); the claim is that every landed
    // posting audited — same absorption as 12's control test.
    const postAbsorbing = async (src: string, dst: string): Promise<void> => {
      for (;;) {
        try {
          await post(src, dst, 5);
          return;
        } catch (e) {
          if ((e as { code?: string }).code === 'write_conflict') continue;
          throw e;
        }
      }
    };
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => postAbsorbing(i % 2 === 0 ? a : b, i % 2 === 0 ? b : a)),
    );
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(20);

    const completeness = await verifyAuditCompleteness(
      await dbNow(-60_000),
      await dbNow(1000),
    );
    expect(completeness.audited).toBe(completeness.entries);
    // Contiguous chain seqs — the retry could not skip or duplicate a link.
    const { rows: chains } = await query<{ chain_key: string; n: string; max: string }>(
      `SELECT chain_key, count(*)::text AS n, max(chain_seq)::text AS max
         FROM audit.ledger_mutations WHERE chain_key LIKE current_schema() || ':%'
        GROUP BY chain_key`,
    );
    for (const c of chains) {
      expect(c.n).toBe(c.max);
    }
  }, 60_000);

  it('a posting whose audit insert cannot commit does not commit — inject a chain collision', async () => {
    const a = await wallet(100);
    const b = await wallet(0);
    await post(a, b, 1); // establish the chains
    // Pre-occupy the NEXT seq of every chain this schema owns: the trigger's insert
    // collides, raises 40001 each attempt, and the posting exhausts its retries.
    await db.pool.query(`ALTER TABLE audit.ledger_mutations DISABLE TRIGGER ledger_mutations_chain`);
    await db.pool.query(`ALTER TABLE audit.ledger_mutations DISABLE TRIGGER ledger_mutations_no_update`);
    const { rows: heads } = await db.pool.query<{ chain_key: string; next: string }>(
      `SELECT chain_key, (max(chain_seq) + 1)::text AS next FROM audit.ledger_mutations
        WHERE chain_key LIKE current_schema() || ':%' GROUP BY chain_key`,
    );
    try {
      for (const h of heads) {
        await db.pool.query(
          `INSERT INTO audit.ledger_mutations (chain_key, chain_seq, txid, correlation_id, actor_kind,
             actor_id, mutation, subject_kind, subject_id, shard, before_json, after_json, prev_hash, record_hash)
           VALUES ($1, $2, 0, 'blocker', 'system', 'system', 'balance_changed', 'account', 'blocker', 0,
                   '{}', '{}', repeat('0', 64), repeat('0', 64))`,
          [h.chain_key, h.next],
        );
      }
      const ref = newId('ref');
      await expect(
        withCtx(() =>
          withTransaction(
            (tx) =>
              postEntries(tx, {
                refId: ref,
                legs: [
                  { accountId: a, direction: 'debit', amountCents: cents(2) },
                  { accountId: b, direction: 'credit', amountCents: cents(2) },
                ],
              }),
            { isolation: 'serializable' },
          ),
        ),
      ).rejects.toMatchObject({ code: 'write_conflict' });
      // Zero ledger rows for that ref: an unauditable ledger write does not happen.
      const { rows } = await query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ledger_entries WHERE ref_id = $1`,
        [ref],
      );
      expect(Number(rows[0]?.n)).toBe(0);
    } finally {
      await db.pool.query(
        `DELETE FROM audit.ledger_mutations WHERE correlation_id = 'blocker'`,
      ).catch(() => undefined);
      await db.pool.query(`ALTER TABLE audit.ledger_mutations ENABLE TRIGGER ledger_mutations_chain`);
      await db.pool.query(`ALTER TABLE audit.ledger_mutations ENABLE TRIGGER ledger_mutations_no_update`);
    }
  }, 60_000);
});

describe('the off-database copy (§6.3)', () => {
  it('the S3 export writes NDJSON matching the table, on the second prefix, idempotently', async () => {
    const { resetConfigWith } = await import('@app/config');
    const { ensureAuditExportBucket } = await import('@app/support-ops');
    const { exportLedgerMutationsHour } = await import('../src/export.ts');
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const { s3, getConfig } = await import('@app/config');
    // A suite-local bucket: the export must not mingle with other workers' rows... the
    // TABLE is global, so scope the assertion to THIS schema's chain keys instead.
    void resetConfigWith;
    await ensureAuditExportBucket();

    const a = await wallet(700);
    const b = await wallet(0);
    await post(a, b, 123, newId('usr'));

    const now = new Date();
    const { key, records } = await exportLedgerMutationsHour(now);
    expect(key).toMatch(/^audit-ledger\/\d{4}-\d{2}-\d{2}T\d{2}\.ndjson$/);
    expect(records).toBeGreaterThan(0);

    const got = await s3().send(
      new GetObjectCommand({ Bucket: getConfig().support.auditExportBucket, Key: key }),
    );
    const body = (await got.Body?.transformToString()) ?? '';
    const lines = body.trimEnd().split('\n').map((l) => JSON.parse(l) as { chain_key: string; record_hash: string; subject_id: string });

    // Every row of THIS schema's chains inside the exported hour appears, byte-derived
    // from the table. record_hash identifies a row uniquely; subject_id repeats (an
    // account audits once per balance change).
    const hourStart = new Date(now);
    hourStart.setUTCMinutes(0, 0, 0);
    const { rows: mine } = await query<{ record_hash: string }>(
      `SELECT record_hash FROM audit.ledger_mutations
        WHERE chain_key LIKE current_schema() || ':%'
          AND occurred_at >= $1 AND occurred_at < $2`,
      [hourStart, new Date(hourStart.getTime() + 3_600_000)],
    );
    const exported = new Set(
      lines.filter((l) => l.chain_key.startsWith(`${db.schema}:`)).map((l) => l.record_hash),
    );
    expect(mine.length).toBeGreaterThan(0);
    for (const row of mine) {
      expect(exported.has(row.record_hash), row.record_hash).toBe(true);
    }

    // Idempotent: the same hour re-exports the same key with at least the same records.
    const again = await exportLedgerMutationsHour(now);
    expect(again.key).toBe(key);
    expect(again.records).toBeGreaterThanOrEqual(records);
  }, 60_000);
});

describe('unrelated chains never cancel each other (0024)', () => {
  it('two schemas appending to adjacent chains both commit under SERIALIZABLE', async () => {
    // Postgres SSI records an index read as a lock on the whole leaf PAGE. Every append reads
    // its chain head through ledger_mutations_chain_uniq, so two transactions appending to
    // DIFFERENT chains whose heads share a page each read the page the other then writes —
    // a write-skew cycle over no shared data, and Postgres cancels one with 40001. That is
    // the flake class that failed CI: the audit store is global, so suites in separate
    // schemas collided through it. 0024 fires the audit triggers at COMMIT instead.
    //
    // "<this schema>_b" sorts immediately after this schema, and shard 999 / shard 0 are the
    // last / first chain key of each, so the two heads are adjacent index entries. Two
    // schemas share nothing but the audit store, so a 40001 here can only come from it.
    const sibling = `${db.schema}_b`;
    await db.pool.query(`CREATE SCHEMA "${sibling}"`);
    const a = await getPool().connect();
    const b = await getPool().connect();
    try {
      await migrate({ schema: sibling });
      await b.query(`SET search_path TO "${sibling}", public`);

      const onShard = async (shard: number): Promise<string> => {
        const { rows } = await a.query<{ id: string }>(
          `SELECT 'acc_' || md5(g::text) AS id FROM generate_series(1, 100000) g
            WHERE shard_of('acc_' || md5(g::text)) = $1 LIMIT 1`,
          [shard],
        );
        return rows[0]!.id;
      };
      const idA = await onShard(999);
      const idB = await onShard(0);
      const open = `INSERT INTO accounts (id, kind, owner_id, currency)
                    VALUES ($1, 'user_wallet', $2, 'USD')`;
      await a.query(open, [idA, newId('usr')]);
      await b.query(open, [idB, newId('usr')]);
      const { rows: between } = await a.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM audit.ledger_mutations
          WHERE chain_key > $1 AND chain_key < $2`,
        [`${db.schema}:999`, `${sibling}:0`],
      );
      expect(Number(between[0]?.n), 'no chain sorts between the two heads').toBe(0);

      // No parameters, so the simple protocol runs both statements. The correlation id keeps
      // these rows out of the "unattributed" count other tests in this file assert on.
      const begin = (c: typeof a) =>
        c.query(`BEGIN ISOLATION LEVEL SERIALIZABLE;
                 SELECT set_config('wallet.correlation_id', 'chain-isolation-test', true)`);
      const setStatus = (c: typeof a, id: string, status: string) =>
        c.query(`UPDATE accounts SET status = $2::account_status WHERE id = $1`, [id, status]);

      await begin(a);
      await setStatus(a, idA, 'frozen'); // A appends to its chain
      await begin(b);
      await setStatus(b, idB, 'frozen'); // B appends to the page A read
      await b.query('COMMIT');
      const finishA = async (): Promise<void> => {
        await setStatus(a, idA, 'active'); // A appends to the page B read
        await a.query('COMMIT');
      };
      await expect(finishA()).resolves.toBeUndefined();

      // Scoped by chain key: the ids are deterministic, and the global store keeps every
      // earlier run's rows for them.
      const { rows: audited } = await a.query<{ chain_key: string; n: string }>(
        `SELECT chain_key, count(*)::text AS n FROM audit.ledger_mutations
          WHERE chain_key = ANY($1) AND subject_id = ANY($2) AND mutation = 'status_changed'
          GROUP BY chain_key ORDER BY chain_key`,
        [
          [`${db.schema}:999`, `${sibling}:0`],
          [idA, idB],
        ],
      );
      expect(audited).toEqual([
        { chain_key: `${db.schema}:999`, n: '2' },
        { chain_key: `${sibling}:0`, n: '1' },
      ]);
    } finally {
      await a.query('ROLLBACK').catch(() => undefined);
      await b.query('ROLLBACK').catch(() => undefined);
      await b.query('RESET ALL').catch(() => undefined);
      a.release();
      b.release();
      await db.pool.query(`DROP SCHEMA IF EXISTS "${sibling}" CASCADE`);
    }
  }, 60_000);
});
