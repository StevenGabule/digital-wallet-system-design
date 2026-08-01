/**
 * §9.6 — N5, computed rather than asserted: the counting rules, the bucket arithmetic,
 * multi-process convergence, missing minutes, and the counter/span agreement.
 */
import { Money, newId, runWithContext } from '@app/core';
import { query, withTransaction } from '@app/db';
import { ensureChartOfAccounts, postEntries } from '@app/ledger';
import { authHeader, useTestSchema, useTestServer } from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { observabilityPlugin } from '../src/api-plugin.ts';
import { instrumentPostEntries } from '../src/instrument.ts';
import { availability, flushSlo, recordOutcome, validateWindow } from '../src/sli.ts';
import { flushSpans } from '../src/tracing.ts';
import { opsQuery } from '../src/ops-db.ts';
import { refreshMode, resetModeCacheForTests, setMode } from '../src/mode.ts';

const db = useTestSchema();

const routes: FastifyPluginAsync = async (fastify) => {
  await fastify.register(observabilityPlugin);
  fastify.get('/v1/wallets/me', async () => ({ ok: true }));
  fastify.get('/boom', async () => {
    throw new Error('internal');
  });
  fastify.get('/gone', async (_req, reply) => reply.code(404).send({ error: { code: 'not_found' } }));
  fastify.post('/v1/transfers', async () => ({ ok: true }));
};
const server = useTestServer(routes);

async function seedMinute(sli: 'api' | 'ledger_write', minutesAgo: number, good: number, total: number): Promise<void> {
  await query(
    `INSERT INTO ops_slo_minutes (sli, minute, good, total)
     VALUES ($1, date_trunc('minute', now() - make_interval(mins => $2)), $3, $4)
     ON CONFLICT (sli, minute) DO UPDATE SET good = EXCLUDED.good, total = EXCLUDED.total`,
    [sli, minutesAgo, good, total],
  );
}

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
  await db.pool.query(
    `INSERT INTO ops_degradation_mode (id, mode, reason, actor_id)
     VALUES (1, 'full', 'test seed', 'system') ON CONFLICT (id) DO NOTHING`,
  );
  resetModeCacheForTests();
  await refreshMode();
  await flushSlo(); // drain any counters a previous test's requests accumulated
  await db.pool.query(`TRUNCATE ops_slo_minutes`);
});

describe('availability (§6.6)', () => {
  it('a 4xx counts good, a 500 counts bad, and a 503 attributable to a declared mode counts good', async () => {
    const a = authHeader();
    await fetch(`${server.url}/v1/wallets/me`, { headers: a }); // 200 good
    await fetch(`${server.url}/gone`, { headers: a }); // 404 good — a correct answer
    await fetch(`${server.url}/boom`, { headers: a }); // 500 bad
    await flushSlo();
    let report = await availability('api', new Date(Date.now() - 60_000), new Date());
    expect(report.total).toBe(3);
    expect(report.good).toBe(2);

    // Declared read_only: the blocked money move 503 counts GOOD — the system did exactly
    // what the operator told it to.
    await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
      setMode(
        { userId: newId('usr'), scopes: ['support:write'] },
        { mode: 'read_only', reason: 'declared window', expectedVersion: 1 },
      ),
    );
    await refreshMode();
    const blocked = await fetch(`${server.url}/v1/transfers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...a },
      body: '{}',
    });
    expect(blocked.status).toBe(503);
    await flushSlo();
    report = await availability('api', new Date(Date.now() - 60_000), new Date());
    expect(report.total).toBe(4);
    expect(report.good).toBe(3); // the declared 503 joined the numerator
  });

  it('ratio and errorBudgetRemainingRatio arithmetic at, above and below target', async () => {
    // Exactly at target over 20 minutes: 10 000 requests, 5 bad = 99.95%.
    for (let i = 1; i <= 20; i += 1) await seedMinute('api', i, 500 - (i <= 5 ? 1 : 0), 500);
    const from = new Date(Date.now() - 21 * 60_000);
    const to = new Date();
    const at = await availability('api', from, to);
    expect(at.total).toBe(10_000);
    expect(at.ratio).toBeCloseTo(0.9995, 6);
    expect(at.errorBudgetRemainingRatio).toBeCloseTo(0, 6);

    await db.pool.query(`TRUNCATE ops_slo_minutes`);
    await seedMinute('api', 1, 10_000, 10_000); // perfect: budget fully remaining
    const above = await availability('api', from, to);
    expect(above.ratio).toBe(1);
    expect(above.errorBudgetRemainingRatio).toBeCloseTo(1, 6);

    await db.pool.query(`TRUNCATE ops_slo_minutes`);
    await seedMinute('api', 1, 9_990, 10_000); // 99.9% < target: budget overspent, negative
    const below = await availability('api', from, to);
    expect(below.errorBudgetRemainingRatio).toBeLessThan(0);
  });

  it('concurrent flushes from three processes converge on one bucket — sums exact', async () => {
    const record = (n: number): void => {
      for (let i = 0; i < n; i += 1) recordOutcome('ledger_write', i % 10 !== 0);
    };
    record(30);
    // Three "processes": three concurrent flushes of independently-recorded counters plus
    // direct upserts emulating sibling tasks.
    await Promise.all([
      flushSlo(),
      query(
        `INSERT INTO ops_slo_minutes (sli, minute, good, total)
         VALUES ('ledger_write', date_trunc('minute', now()), 27, 30)
         ON CONFLICT (sli, minute) DO UPDATE
           SET good = ops_slo_minutes.good + EXCLUDED.good, total = ops_slo_minutes.total + EXCLUDED.total`,
      ),
      query(
        `INSERT INTO ops_slo_minutes (sli, minute, good, total)
         VALUES ('ledger_write', date_trunc('minute', now()), 27, 30)
         ON CONFLICT (sli, minute) DO UPDATE
           SET good = ops_slo_minutes.good + EXCLUDED.good, total = ops_slo_minutes.total + EXCLUDED.total`,
      ),
    ]);
    const report = await availability('ledger_write', new Date(Date.now() - 120_000), new Date());
    expect(report.total).toBe(90);
    expect(report.good).toBe(81);
  });

  it('a minute with no row is reported as missing, not as good', async () => {
    await seedMinute('api', 2, 100, 100);
    const report = await availability('api', new Date(Date.now() - 10 * 60_000), new Date());
    expect(report.minutesMissing).toBe(9); // ten expected buckets, one present
    expect(report.ratio).toBe(1); // the present data is clean — the GAP is reported apart
  });

  it('window validation: invalid sli, unparsable, inverted, future, and >90 days', async () => {
    expect(() => validateWindow('nope', new Date(0).toISOString(), new Date().toISOString())).toThrowError(
      expect.objectContaining({ code: 'invalid_sli' }) as Error,
    );
    expect(() => validateWindow('api', 'garbage', new Date().toISOString())).toThrowError(
      expect.objectContaining({ code: 'invalid_window' }) as Error,
    );
    const now = Date.now();
    expect(() =>
      validateWindow('api', new Date(now).toISOString(), new Date(now - 1000).toISOString()),
    ).toThrowError(expect.objectContaining({ code: 'invalid_window' }) as Error);
    expect(() =>
      validateWindow('api', new Date(now).toISOString(), new Date(now + 3_600_000).toISOString()),
    ).toThrowError(expect.objectContaining({ code: 'invalid_window' }) as Error);
    expect(() =>
      validateWindow('api', new Date(now - 91 * 86_400_000).toISOString(), new Date(now).toISOString()),
    ).toThrowError(expect.objectContaining({ code: 'window_too_large' }) as Error);
  });

  it('the ledger_write counter and the ledger.postEntries span agree over a 200-operation run, retries included', async () => {
    const a = newId('acc');
    await db.pool.query(
      `INSERT INTO accounts (id, kind, owner_id, currency, balance_cents) VALUES ($1, 'user_wallet', $2, 'USD', 100000)`,
      [a, newId('usr')],
    );
    const b = newId('acc');
    await db.pool.query(
      `INSERT INTO accounts (id, kind, owner_id, currency, balance_cents) VALUES ($1, 'user_wallet', $2, 'USD', 100000)`,
      [b, newId('usr')],
    );
    const instrumented = instrumentPostEntries(postEntries);
    const corr = newId('req');
    const OPERATIONS = 200;
    // Concurrent pairs guarantee some 40001 retries ride along; each logical operation must
    // still count exactly once.
    const one = (i: number): Promise<unknown> =>
      runWithContext({ correlationId: corr, requestId: newId('req') }, () =>
        withTransaction(
          (tx) =>
            instrumented(tx, {
              refId: newId('ref'),
              legs: [
                { accountId: i % 2 === 0 ? a : b, direction: 'debit', amountCents: Money.fromCents(1) },
                { accountId: i % 2 === 0 ? b : a, direction: 'credit', amountCents: Money.fromCents(1) },
              ],
            }),
          { isolation: 'serializable' },
        ),
      );
    const settled = await Promise.allSettled(Array.from({ length: OPERATIONS }, (_, i) => one(i)));
    const succeeded = settled.filter((r) => r.status === 'fulfilled').length;
    const failed = OPERATIONS - succeeded;

    await flushSlo();
    await flushSpans();
    const report = await availability('ledger_write', new Date(Date.now() - 120_000), new Date());
    expect(report.total).toBe(OPERATIONS); // one SLI event per LOGICAL call, retries absorbed
    expect(report.good).toBe(succeeded);
    expect(report.total - report.good).toBe(failed);

    const { rows: spans } = await opsQuery<{ n: string }>(
      `SELECT count(*)::text AS n FROM ops_spans WHERE correlation_id = $1 AND name = 'ledger.postEntries'`,
      [corr],
    );
    // The span wrapper ran once per ATTEMPT; the SLI once per OPERATION — the trace can
    // show more attempts, never fewer operations.
    expect(Number(spans[0]?.n)).toBeGreaterThanOrEqual(OPERATIONS);
  }, 120_000);
});
