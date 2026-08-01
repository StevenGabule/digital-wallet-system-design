/**
 * §9.9 — the /ops HTTP surface: scopes, error codes, the audit-reader pool separation, and
 * the structural absence of any audit-writing route.
 */
import { signToken } from '@app/auth';
import { Money, newId, runWithContext } from '@app/core';
import { withTransaction } from '@app/db';
import { ensureChartOfAccounts, postEntries } from '@app/ledger';
import { authHeader, useTestSchema, useTestServer } from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { observabilityPlugin } from '../src/api-plugin.ts';
import { readinessRoutes } from '../src/readiness.ts';
import { opsRoutes } from '../src/routes.ts';
import { refreshMode, resetModeCacheForTests } from '../src/mode.ts';
import { flushSpans, withSpan } from '../src/tracing.ts';
import { opsQuery } from '../src/ops-db.ts';

const db = useTestSchema();

const routes: FastifyPluginAsync = async (fastify) => {
  await fastify.register(observabilityPlugin);
  await fastify.register(readinessRoutes({ service: 'test-ops', checks: ['postgres'] }));
  await fastify.register(opsRoutes);
};
const server = useTestServer(routes);

const support = (): Record<string, string> =>
  ({ authorization: `Bearer ${signToken({ userId: newId('usr'), scopes: ['support:read', 'support:write'] })}` });

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
  await db.pool.query(
    `INSERT INTO ops_degradation_mode (id, mode, reason, actor_id)
     VALUES (1, 'full', 'test seed', 'system') ON CONFLICT (id) DO NOTHING`,
  );
  resetModeCacheForTests();
  await refreshMode();
});

describe('the /ops surface (§5, §9.9)', () => {
  it('livez never touches a dependency; readyz reports checks and 503s in outage', async () => {
    const live = await fetch(`${server.url}/livez`);
    expect(live.status).toBe(200);
    expect((await live.json()) as object).toMatchObject({ status: 'ok', service: 'test-ops' });

    const ready = await fetch(`${server.url}/readyz`);
    expect(ready.status).toBe(200);
    expect((await ready.json()) as object).toMatchObject({
      status: 'ready',
      checks: { postgres: 'ok' },
    });

    await db.pool.query(
      `UPDATE ops_degradation_mode SET mode = 'outage', reason = 'drill', version = version + 1 WHERE id = 1`,
    );
    await refreshMode();
    const drained = await fetch(`${server.url}/readyz`);
    expect(drained.status).toBe(503); // a declared outage drains the balancer, no deploy
    await db.pool.query(
      `UPDATE ops_degradation_mode SET mode = 'full', reason = 'restore', version = version + 1 WHERE id = 1`,
    );
    await refreshMode();
  });

  it('every /ops route rejects a principal missing support scopes with 403', async () => {
    const wallet = authHeader(); // wallet:read/write only
    for (const path of ['/ops/mode', '/ops/mode/history', '/ops/availability', '/ops/coverage']) {
      const res = await fetch(`${server.url}${path}`, { headers: wallet });
      expect(res.status, path).toBe(403);
    }
    const put = await fetch(`${server.url}/ops/mode`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...wallet },
      body: JSON.stringify({ mode: 'read_only', reason: 'nope', expectedVersion: 1 }),
    });
    expect(put.status).toBe(403);
  });

  it('PUT /ops/mode: invalid_mode 400, reason_required 422, version conflict 409', async () => {
    const s = support();
    const put = (body: unknown): Promise<Response> =>
      fetch(`${server.url}/ops/mode`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', ...s },
        body: JSON.stringify(body),
      });
    expect((await put({ mode: 'sideways', reason: 'valid reason', expectedVersion: 1 })).status).toBe(400);
    expect((await put({ mode: 'read_only', reason: 'x', expectedVersion: 1 })).status).toBe(422);
    expect((await put({ mode: 'read_only', reason: 'stale operator', expectedVersion: 999 })).status).toBe(409);

    const current = await fetch(`${server.url}/ops/mode`, { headers: s });
    const { version } = (await current.json()) as { version: number };
    const ok = await put({ mode: 'read_only', reason: 'drill window', expectedVersion: version });
    expect(ok.status).toBe(200);
    const history = await fetch(`${server.url}/ops/mode/history`, { headers: s });
    expect(((await history.json()) as { transitions: unknown[] }).transitions.length).toBeGreaterThan(0);
    // restore
    const again = await fetch(`${server.url}/ops/mode`, { headers: s });
    const restored = (await again.json()) as { version: number };
    await put({ mode: 'full', reason: 'restore', expectedVersion: restored.version });
  });

  it('PUT /ops/mode rejects a PAN in the reason — panGuard, live (the allowlist negative control)', async () => {
    const res = await fetch(`${server.url}/ops/mode`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...support() },
      body: JSON.stringify({ mode: 'read_only', reason: 'card 4111111111111111 leaked', expectedVersion: 1 }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('pan_in_request_body');
  });

  it('GET /ops/traces: 404 unknown, 200 with linked traces, 410 once spans expire but the audit remembers', async () => {
    const s = support();
    expect((await fetch(`${server.url}/ops/traces/req_unknown`, { headers: s })).status).toBe(404);

    const corr = newId('req');
    await runWithContext({ correlationId: corr, requestId: newId('req') }, () =>
      withSpan('probe-root', async () => undefined),
    );
    await flushSpans();
    const ok = await fetch(`${server.url}/ops/traces/${corr}`, { headers: s });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { traces: Array<{ rootName: string }> };
    expect(body.traces[0]?.rootName).toBe('probe-root');

    // 410: the correlation lives in the audit store but its spans are gone.
    const audited = newId('req');
    const a = newId('acc');
    await db.pool.query(
      `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
      [a, newId('usr')],
    );
    await runWithContext({ correlationId: audited, requestId: newId('req') }, () =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: Money.fromCents(2) },
              { accountId: a, direction: 'credit', amountCents: Money.fromCents(2) },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );
    const gone = await fetch(`${server.url}/ops/traces/${audited}`, { headers: s });
    expect(gone.status).toBe(410);
    expect(((await gone.json()) as { error: { code: string } }).error.code).toBe('trace_expired');
  });

  it('/ops/audit/ledger requires a filter, serves via the audit-reader role, and the ops role cannot read the table', async () => {
    const s = support();
    const bare = await fetch(`${server.url}/ops/audit/ledger`, { headers: s });
    expect(bare.status).toBe(422);
    expect(((await bare.json()) as { error: { code: string } }).error.code).toBe('filter_required');

    const a = newId('acc');
    await db.pool.query(
      `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
      [a, newId('usr')],
    );
    const refId = newId('ref');
    await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId,
            legs: [
              { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: Money.fromCents(8) },
              { accountId: a, direction: 'credit', amountCents: Money.fromCents(8) },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );
    const res = await fetch(`${server.url}/ops/audit/ledger?refId=${refId}`, { headers: s });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { records: Array<{ mutation: string }>; chainVerified: boolean };
    expect(body.records.length).toBeGreaterThan(0);
    expect(body.chainVerified).toBe(true);

    // The independence teeth: wallet_ops (the pool the REST of /ops uses) holds nothing on
    // the audit table, so an injection reachable from /ops/traces cannot read the trail.
    await expect(
      opsQuery(`SELECT count(*) FROM audit.ledger_mutations`),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('/ops/audit/chain: 404 unknown chain; ok verdict for a real one', async () => {
    const s = support();
    expect(
      (await fetch(`${server.url}/ops/audit/chain?chainKey=missing:99`, { headers: s })).status,
    ).toBe(404);
    const a = newId('acc');
    await db.pool.query(
      `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
      [a, newId('usr')],
    );
    await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: Money.fromCents(3) },
              { accountId: a, direction: 'credit', amountCents: Money.fromCents(3) },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );
    const { rows } = await db.pool.query<{ chain_key: string }>(
      `SELECT DISTINCT chain_key FROM audit.ledger_mutations WHERE chain_key LIKE current_schema() || ':%' LIMIT 1`,
    );
    const verdict = await fetch(
      `${server.url}/ops/audit/chain?chainKey=${encodeURIComponent(rows[0]!.chain_key)}`,
      { headers: s },
    );
    expect(verdict.status).toBe(200);
    expect(((await verdict.json()) as { ok: boolean }).ok).toBe(true);
  });

  it('there is NO route that writes an audit record — enumeration, in 10 §9.1\'s shape', async () => {
    const { default: Fastify } = await import('fastify');
    const probe = Fastify({ logger: false });
    const seen: Array<{ method: string; url: string }> = [];
    probe.addHook('onRoute', (r) => {
      const methods = Array.isArray(r.method) ? r.method : [r.method];
      for (const m of methods) seen.push({ method: m, url: r.url });
    });
    await probe.register(opsRoutes);
    await probe.close();
    const auditRoutes = seen.filter(({ url }) => url.startsWith('/ops/audit'));
    expect(auditRoutes.length).toBeGreaterThan(0);
    expect(auditRoutes.every(({ method }) => method === 'GET' || method === 'HEAD')).toBe(true);
  });
});
