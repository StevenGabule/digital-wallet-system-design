/** §9.4 — the query surface through the REAL buildServer, plus the N4 smoke (plan D8). */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 120_000 });
import { newId } from '@app/core';
import { authHeader, useTestSchema, useTestServer } from '@app/test-support';
import { ensureMonthlyIndices, indexBatch, osRequest, resetBreaker } from '../src/index.ts';
import { ensureChartOfAccounts } from '@app/ledger';
import { historyRoutes } from '../src/routes.ts';
import { monthlyIndexName } from '../src/mapping.ts';
import type { TxnDoc } from '../src/types.ts';

const db = useTestSchema();
const server = useTestServer(historyRoutes());

interface Viewer {
  userId: string;
  walletId: string;
  auth: Record<string, string>;
}

async function viewer(): Promise<Viewer> {
  const userId = newId('usr');
  await db.pool.query(`INSERT INTO users (id) VALUES ($1)`, [userId]);
  const walletId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [walletId, userId],
  );
  return { userId, walletId, auth: authHeader({ userId, scopes: ['wallet:read'] }) };
}

let docSeq = 0;
function seedDoc(v: Viewer, over: Partial<Record<string, unknown>> = {}): TxnDoc {
  docSeq += 1;
  const txn = newId('txn');
  const occurredAt = (over.occurred_at as string | undefined) ?? new Date(Date.now() - docSeq * 60_000).toISOString();
  const amount = (over.amount_cents as number | undefined) ?? -2_500;
  const body = {
    txn_id: txn,
    wallet_id: v.walletId,
    user_id: v.userId,
    ref_id: newId('ref'),
    type: 'transfer',
    status: 'completed',
    direction: amount >= 0 ? 'in' : 'out',
    amount_cents: amount,
    abs_amount_cents: Math.abs(amount),
    balance_after_cents: null,
    currency: 'USD',
    counterparty: { kind: 'user', id: 'usr_cp', handle: 'jane', display_name: 'Jane Okafor' },
    note: 'dinner split',
    occurred_at: occurredAt,
    indexed_at: new Date().toISOString(),
    event_seq: docSeq,
    ...over,
  };
  return {
    _id: `${txn}:${v.walletId}`,
    routing: v.walletId,
    version: docSeq,
    index: monthlyIndexName('v1', occurredAt),
    body,
  };
}

async function seed(v: Viewer, docs: TxnDoc[]): Promise<void> {
  const res = await indexBatch(docs);
  expect(res.failed).toEqual([]);
  await osRequest('POST', '/wallet_txn-v1-*/_refresh');
}

async function call(path: string, auth: Record<string, string>) {
  const res = await fetch(`${server.url}${path}`, { headers: auth });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

const errCode = (j: Record<string, unknown>): string =>
  ((j.error as { code?: string } | undefined)?.code ?? '');

beforeAll(async () => {
  resetBreaker();
  await ensureMonthlyIndices();
});

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

beforeEach(() => {
  docSeq = 0;
});

describe('§9.4 filters and pagination', () => {
  it('every filter dimension, one by one, then all seven combined', async () => {
    const v = await viewer();
    await seed(v, [
      seedDoc(v, {
        type: 'topup', status: 'pending', amount_cents: 4_000, note: 'from bank',
        counterparty: { kind: 'bank', id: 'bank', handle: null, display_name: 'Bank transfer' },
      }),
      seedDoc(v, { type: 'transfer', status: 'completed', amount_cents: -2_500, note: 'dinner split' }),
      seedDoc(v, {
        type: 'payment',
        status: 'completed',
        amount_cents: -9_900,
        note: null,
        counterparty: { kind: 'merchant', id: 'mer_x', handle: null, display_name: "Jane's Coffee" },
      }),
    ]);
    const q = async (params: string) => {
      const res = await call(`/v1/wallets/me/transactions?${params}`, v.auth);
      expect(res.status, params).toBe(200);
      return (res.json.items as { txnId: string; amountCents: number }[]);
    };

    expect(await q('type=topup')).toHaveLength(1);
    expect(await q('status=pending')).toHaveLength(1);
    expect(await q('direction=out')).toHaveLength(2);
    expect(await q('counterparty=%40jane')).toHaveLength(1);
    expect(await q('counterparty=mer_x')).toHaveLength(1);
    expect(await q('minAmount=3000')).toHaveLength(2); // magnitude: +4000 and −9900
    expect(await q('maxAmount=3000')).toHaveLength(1);
    expect(await q('q=dinner')).toHaveLength(1);
    expect(await q("q=Jane's")).toHaveLength(2); // Jane Okafor + Jane's Coffee, never the bank row
    const from = new Date(Date.now() - 3_600_000).toISOString();
    const combined = await q(
      `from=${encodeURIComponent(from)}&type=payment&status=completed&direction=out&counterparty=mer_x&minAmount=5000&maxAmount=20000&q=coffee`,
    );
    expect(combined).toHaveLength(1);
  });

  it('amount range is magnitude: minAmount=1000 returns both −2500 and +2500', async () => {
    const v = await viewer();
    await seed(v, [seedDoc(v, { amount_cents: -2_500 }), seedDoc(v, { amount_cents: 2_500, direction: 'in' })]);
    const res = await call('/v1/wallets/me/transactions?minAmount=1000', v.auth);
    expect((res.json.items as unknown[]).length).toBe(2);
  });

  it('cursor pagination is stable under concurrent writes — no dupes, no skips, no head drift', async () => {
    const v = await viewer();
    await seed(v, Array.from({ length: 30 }, () => seedDoc(v)));
    const p1 = await call('/v1/wallets/me/transactions?limit=20', v.auth);
    const cursor = p1.json.nextCursor as string;
    expect(cursor).toBeTruthy();

    // Ten NEW transactions land between page 1 and page 2.
    await seed(v, Array.from({ length: 10 }, (_, i) => seedDoc(v, { occurred_at: new Date(Date.now() + i + 1).toISOString() })));

    const p2 = await call(`/v1/wallets/me/transactions?limit=20&cursor=${encodeURIComponent(cursor)}`, v.auth);
    const ids1 = (p1.json.items as { txnId: string }[]).map((x) => x.txnId);
    const ids2 = (p2.json.items as { txnId: string }[]).map((x) => x.txnId);
    expect(ids2).toHaveLength(10); // the original tail — the 10 new rows do NOT appear
    expect(new Set([...ids1, ...ids2]).size).toBe(30);
  });

  it('identical timestamps paginate completely on the txn_id tiebreaker', async () => {
    const v = await viewer();
    // Any FIXED timestamp works for the tiebreaker claim, but it must (a) land in a month
    // whose index exists and (b) be in the PAST — the query window is occurred_at < now.
    // A hardcoded date is a month-boundary time bomb: this line first failed the day after
    // its hardcoded month ended. max(month start, now − 1 h) satisfies both, forever.
    const nowMs = Date.now();
    const d = new Date(nowMs);
    const monthStartMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    const t = new Date(Math.max(monthStartMs, nowMs - 3_600_000)).toISOString();
    await seed(v, Array.from({ length: 50 }, () => seedDoc(v, { occurred_at: t })));
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 6; page += 1) {
      const res = await call(
        `/v1/wallets/me/transactions?limit=10${cursor !== undefined ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        v.auth,
      );
      for (const item of res.json.items as { txnId: string }[]) {
        expect(seen.has(item.txnId)).toBe(false);
        seen.add(item.txnId);
      }
      cursor = (res.json.nextCursor as string | null) ?? undefined;
      if (cursor === undefined) break;
    }
    expect(seen.size).toBe(50);
  });

  it('cursor_filter_mismatch 409; invalid cursors 400; unknown params 400; range cap 400', async () => {
    const v = await viewer();
    await seed(v, Array.from({ length: 26 }, () => seedDoc(v)));
    const p1 = await call('/v1/wallets/me/transactions?limit=25', v.auth);
    const cursor = p1.json.nextCursor as string;

    const mismatched = await call(
      `/v1/wallets/me/transactions?type=topup&cursor=${encodeURIComponent(cursor)}`,
      v.auth,
    );
    expect(mismatched.status).toBe(409);
    expect(errCode(mismatched.json)).toBe('cursor_filter_mismatch');

    for (const bad of ['%%%', 'bm90anNvbg', Buffer.from('{"v":9}').toString('base64url')]) {
      const res = await call(`/v1/wallets/me/transactions?cursor=${bad}`, v.auth);
      expect(res.status, bad).toBe(400);
      expect(errCode(res.json)).toBe('invalid_cursor');
    }

    expect((await call('/v1/wallets/me/transactions?wat=1', v.auth)).status).toBe(400);
    expect((await call('/v1/wallets/me/transactions?minAmount=-5', v.auth)).status).toBe(400);
    expect((await call('/v1/wallets/me/transactions?limit=101', v.auth)).status).toBe(400);
    const wide = await call(
      `/v1/wallets/me/transactions?from=2020-01-01T00:00:00Z&to=2026-01-01T00:00:00Z`,
      v.auth,
    );
    expect(wide.status).toBe(400);
    expect(errCode(wide.json)).toBe('date_range_too_wide');
  });

  it('no cross-wallet leakage: each principal sees only its own documents', async () => {
    const a = await viewer();
    const b = await viewer();
    await seed(a, [seedDoc(a, { note: 'alpha only' })]);
    await seed(b, [seedDoc(b, { note: 'beta only' })]);
    const forA = await call('/v1/wallets/me/transactions', a.auth);
    const forB = await call('/v1/wallets/me/transactions', b.auth);
    expect((forA.json.items as { note: string }[]).every((x) => x.note === 'alpha only')).toBe(true);
    expect((forB.json.items as { note: string }[]).every((x) => x.note === 'beta only')).toBe(true);
  });

  it('403 vs 404 on the single-transaction read', async () => {
    const a = await viewer();
    const b = await viewer();
    // A REAL transaction on A's wallet, via the ledger.
    const refId = newId('ref');
    const txnId = newId('txn');
    await db.pool.query(
      `INSERT INTO transactions (id, type, status, initiator_id, counterparty_id, amount_cents, currency, ref_id)
       VALUES ($1, 'p2p_transfer', 'completed', $2, $3, 500, 'USD', $4)`,
      [txnId, a.userId, b.userId, refId],
    );
    // Legs via raw insert are blocked by 02's triggers in spirit; use postEntries.
    const { postEntries } = await import('@app/ledger');
    const { withTransaction } = await import('@app/db');
    const { runWithContext } = await import('@app/core');
    await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId,
            legs: [
              { accountId: a.walletId, direction: 'credit', amountCents: 500 as never },
              { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: 500 as never },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );

    expect((await call(`/v1/wallets/me/transactions/${txnId}`, a.auth)).status).toBe(200);
    const forbidden = await call(`/v1/wallets/me/transactions/${txnId}`, b.auth);
    expect(forbidden.status).toBe(403);
    expect(errCode(forbidden.json)).toBe('transaction_forbidden');
    const missing = await call(`/v1/wallets/me/transactions/txn_0000000000000000`, b.auth);
    expect(missing.status).toBe(404);
    expect(errCode(missing.json)).toBe('transaction_not_found');
  });
});

describe('N4 smoke (plan D8)', () => {
  it('seeded index: p50 < 50 ms, p99 < 150 ms over 200 requests', async () => {
    const v = await viewer();
    await seed(v, Array.from({ length: 120 }, () => seedDoc(v)));
    await db.pool.query(`SELECT 1`); // warm the pg pool
    await call('/v1/wallets/me/transactions', v.auth); // warm route + caches

    const samples: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      const filtered = i % 2 === 1; // half hit the cache path, half hit OpenSearch
      const path = filtered
        ? '/v1/wallets/me/transactions?direction=out&minAmount=1'
        : '/v1/wallets/me/transactions';
      const started = performance.now();
      const res = await call(path, v.auth);
      samples.push(performance.now() - started);
      expect(res.status).toBe(200);
    }
    samples.sort((x, y) => x - y);
    const p50 = samples[Math.floor(samples.length * 0.5)] as number;
    const p99 = samples[Math.floor(samples.length * 0.99)] as number;
    expect(p50).toBeLessThan(50);
    expect(p99).toBeLessThan(150);
  });
});
