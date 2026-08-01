/**
 * §9.2/§9.3 — correlation propagation across the hops 13 owns, and the span model: nesting,
 * links, role-isolated flush, the retried-transaction shape, and the consumer linkage.
 */
import { Money, newId, runWithContext } from '@app/core';
import { query, withTransaction } from '@app/db';
import { ensureChartOfAccounts, postEntries } from '@app/ledger';
import { authHeader, useTestSchema, useTestServer } from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { observabilityPlugin } from '../src/api-plugin.ts';
import { instrumentPostEntries } from '../src/instrument.ts';
import { flushSpans, resolveAnchor, withEventContext, withSpan } from '../src/tracing.ts';
import { opsQuery } from '../src/ops-db.ts';

const db = useTestSchema();

const routes: FastifyPluginAsync = async (fastify) => {
  await fastify.register(observabilityPlugin);
  fastify.get('/probe', async () => ({ ok: true }));
};
const server = useTestServer(routes);

const cents = (n: number): Money => Money.fromCents(n);
const withCtx = <T>(correlationId: string, fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId, requestId: newId('req') }, fn);

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

describe('correlation propagation (§9.2)', () => {
  it('hop 1: an inbound X-Correlation-Id is adopted verbatim; absent, one is minted and echoed', async () => {
    const supplied = `req_${'a'.repeat(16)}`;
    const res = await fetch(`${server.url}/probe`, {
      headers: { ...authHeader(), 'x-correlation-id': supplied },
    });
    expect(res.headers.get('x-correlation-id')).toBe(supplied);

    const minted = await fetch(`${server.url}/probe`, { headers: authHeader() });
    expect(minted.headers.get('x-correlation-id')).toMatch(/^req_/);
  });

  it('hop 3: the session GUC inside withTransaction equals the request context, and the audit row carries it', async () => {
    const corr = newId('req');
    const a = newId('acc');
    await db.pool.query(
      `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
      [a, newId('usr')],
    );
    const refId = newId('ref');
    await withCtx(corr, () =>
      withTransaction(
        async (tx) => {
          const { rows } = await tx.query<{ v: string }>(
            `SELECT current_setting('wallet.correlation_id', true) AS v`,
          );
          expect(rows[0]?.v).toBe(corr);
          return postEntries(tx, {
            refId,
            legs: [
              { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: cents(4) },
              { accountId: a, direction: 'credit', amountCents: cents(4) },
            ],
          });
        },
        { isolation: 'serializable' },
      ),
    );
    const { rows: audit } = await query<{ correlation_id: string }>(
      `SELECT correlation_id FROM audit.ledger_mutations WHERE ref_id = $1`,
      [refId],
    );
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.every((r) => r.correlation_id === corr)).toBe(true);

    // hop 4: the outbox row written by the same transaction carries the same id.
    const { rows: outbox } = await query<{ correlation_id: string }>(
      `SELECT correlation_id FROM outbox_events WHERE aggregate_id = $1`,
      [refId],
    );
    expect(outbox[0]?.correlation_id).toBe(corr);
  });

  it('one correlation id spans request → posting → audit → outbox → consumer, with a linked trace', async () => {
    const corr = newId('req');
    const a = newId('acc');
    await db.pool.query(
      `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
      [a, newId('usr')],
    );
    const refId = newId('ref');
    const instrumented = instrumentPostEntries(postEntries);

    // The producing "request": a root span wrapping the posting.
    await withCtx(corr, () =>
      withSpan('transfer', () =>
        withTransaction(
          (tx) =>
            instrumented(tx, {
              refId,
              legs: [
                { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: cents(6) },
                { accountId: a, direction: 'credit', amountCents: cents(6) },
              ],
            }),
          { isolation: 'serializable' },
        ),
      ),
    );
    await flushSpans();

    // The consumer hop: withEventContext re-enters the SAME correlation and derives a link
    // to the producer's trace — asserted from the stored rows, not from names.
    await withEventContext(
      {
        eventId: newId('req'),
        type: 'transfer.completed',
        aggregateId: refId,
        payload: { refId },
        correlationId: corr,
        occurredAt: new Date().toISOString(),
        eventSeq: 1,
      },
      async () => undefined,
    );
    await flushSpans();

    const { rows: spans } = await opsQuery<{
      trace_id: string;
      name: string;
      links: Array<{ traceId: string; reason: string }>;
      correlation_id: string;
    }>(`SELECT trace_id, name, links, correlation_id FROM ops_spans WHERE correlation_id = $1`, [corr]);
    const traces = new Set(spans.map((s) => s.trace_id));
    expect(traces.size).toBeGreaterThanOrEqual(2); // producer + consumer, linked not merged
    const producer = spans.find((s) => s.name === 'transfer');
    const consumer = spans.find((s) => s.name === 'consumer.transfer.completed');
    expect(producer).toBeDefined();
    expect(consumer).toBeDefined();
    expect(consumer!.links).toEqual([{ traceId: producer!.trace_id, reason: 'causal_producer' }]);
    expect(consumer!.trace_id).not.toBe(producer!.trace_id);

    // The audit rows carry the same one correlation id — never re-minted mid-chain.
    const { rows: audit } = await query<{ n: string }>(
      `SELECT count(DISTINCT correlation_id)::text AS n FROM audit.ledger_mutations WHERE ref_id = $1`,
      [refId],
    );
    expect(audit[0]?.n).toBe('1');
  });
});

describe('the span model (§9.3)', () => {
  it('withSpan nests, restores the parent on return and throw, and end() twice writes one row', async () => {
    const corr = newId('req');
    await withCtx(corr, async () => {
      await withSpan('outer', async (outer) => {
        await withSpan('inner-ok', async (inner) => {
          expect(inner.parentSpanId).toBe(outer.spanId);
          expect(inner.traceId).toBe(outer.traceId);
        });
        await withSpan('inner-throw', async () => {
          throw new Error('boom');
        }).catch(() => undefined);
        // Parent restored after both.
        await withSpan('inner-after', async (after) => {
          expect(after.parentSpanId).toBe(outer.spanId);
        });
        outer.end();
        outer.end(); // idempotent
      });
    });
    await flushSpans();
    const { rows } = await opsQuery<{ name: string; status: string }>(
      `SELECT name, status FROM ops_spans WHERE correlation_id = $1 ORDER BY started_at`,
      [corr],
    );
    expect(rows.filter((r) => r.name === 'outer')).toHaveLength(1); // one row, not two
    expect(rows.find((r) => r.name === 'inner-throw')?.status).toBe('error');
  });

  it('a retried transaction shows two tx.attempt spans, the first with pg_code=40001 — forced concurrently', async () => {
    const a = newId('acc');
    const b = newId('acc');
    for (const id of [a, b]) {
      await db.pool.query(
        `INSERT INTO accounts (id, kind, owner_id, currency, balance_cents) VALUES ($1, 'user_wallet', $2, 'USD', 100000)`,
        [id, newId('usr')],
      );
    }
    const instrumented = instrumentPostEntries(postEntries);
    const corr = newId('req');
    const post = (from: string, to: string): Promise<unknown> =>
      withCtx(corr, () =>
        withTransaction(
          async (tx) => {
            const result = await instrumented(tx, {
              refId: newId('ref'),
              legs: [
                { accountId: from, direction: 'debit', amountCents: cents(1) },
                { accountId: to, direction: 'credit', amountCents: cents(1) },
              ],
            });
            // Widen the conflict window so the two transactions genuinely overlap.
            await new Promise((resolve) => setTimeout(resolve, 30));
            return result;
          },
          { isolation: 'serializable' },
        ),
      );
    // A genuinely concurrent conflict is the only way to produce a 40001 (§9.3).
    for (let round = 0; round < 10; round += 1) {
      await Promise.allSettled([post(a, b), post(b, a)]);
      await flushSpans();
      const { rows } = await opsQuery<{ name: string; attributes: { pg_code?: string } }>(
        `SELECT name, attributes FROM ops_spans WHERE correlation_id = $1 AND name LIKE 'tx.attempt%'`,
        [corr],
      );
      const conflicted = rows.find((r) => r.attributes.pg_code === '40001');
      const retried = rows.find((r) => r.name === 'tx.attempt[2]');
      if (conflicted !== undefined && retried !== undefined) return; // the shape appeared
    }
    throw new Error('no 40001 retry shape observed across 10 concurrent rounds');
  }, 60_000);

  it('span flush runs under wallet_ops — a revoked grant drops the batch instead of masking through superuser', async () => {
    const corr = newId('req');
    await db.pool.query(`REVOKE INSERT ON ops_spans FROM wallet_ops`);
    try {
      await withCtx(corr, () => withSpan('doomed', async () => undefined));
      const flushed = await flushSpans();
      expect(flushed).toBe(0); // dropped and counted, never written by a wider role
      const { rows } = await query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ops_spans WHERE correlation_id = $1`,
        [corr],
      );
      expect(Number(rows[0]?.n)).toBe(0);
    } finally {
      await db.pool.query(`GRANT INSERT ON ops_spans TO wallet_ops`);
    }
  });

  it('anchors: first correlation wins; resolveAnchor returns it; a redelivery never repoints', async () => {
    const saga = newId('sag');
    await opsQuery(
      `INSERT INTO ops_trace_anchors (anchor_kind, anchor_value, correlation_id, trace_id)
       VALUES ('saga_id', $1, 'req_first', $2) ON CONFLICT (anchor_kind, anchor_value) DO NOTHING`,
      [saga, 'a'.repeat(32)],
    );
    await opsQuery(
      `INSERT INTO ops_trace_anchors (anchor_kind, anchor_value, correlation_id, trace_id)
       VALUES ('saga_id', $1, 'req_second', $2) ON CONFLICT (anchor_kind, anchor_value) DO NOTHING`,
      [saga, 'b'.repeat(32)],
    );
    const resolved = await resolveAnchor('saga_id', saga);
    expect(resolved).toEqual({ correlationId: 'req_first', traceId: 'a'.repeat(32) });
  });
});
