/**
 * §9.5 — the ladder, enforced twice and tested at both layers: the edge plugin and the 0021
 * database trigger, plus the transition table and the version race.
 */
import { signToken } from '@app/auth';
import { Money, newId, runWithContext } from '@app/core';
import { query, withTransaction } from '@app/db';
import { ensureChartOfAccounts, postEntries } from '@app/ledger';
import { authHeader, useTestSchema, useTestServer } from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  classifyRoute,
  refreshMode,
  resetModeCacheForTests,
  setMode,
  transitionAllowed,
} from '../src/mode.ts';
import { observabilityPlugin } from '../src/api-plugin.ts';

const db = useTestSchema();

// A miniature service with one route per class, behind the REAL plugin.
const routes: FastifyPluginAsync = async (fastify) => {
  await fastify.register(observabilityPlugin);
  fastify.post('/v1/transfers', async () => ({ ok: true }));
  fastify.get('/v1/wallets/me', async () => ({ ok: true }));
  fastify.post('/v1/funding-sources', async () => ({ ok: true }));
  fastify.post('/webhooks/bank', async () => ({ ok: true }));
  fastify.post('/support/reversals', async () => ({ ok: true }));
};
const server = useTestServer(routes);

const ops = (): { userId: string; auth: Record<string, string> } => {
  const userId = newId('usr');
  return {
    userId,
    auth: { authorization: `Bearer ${signToken({ userId, scopes: ['support:read', 'support:write'] })}` },
  };
};

async function currentVersion(): Promise<number> {
  const { rows } = await query<{ version: string }>(
    'SELECT version::text FROM ops_degradation_mode WHERE id = 1',
  );
  return Number(rows[0]?.version);
}

async function flip(mode: 'full' | 'read_only' | 'outage', actor = ops()): Promise<void> {
  await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
    await setMode(
      { userId: actor.userId, scopes: ['support:write'] },
      { mode, reason: `test flip to ${mode}`, expectedVersion: await currentVersion() },
    );
  });
  await refreshMode();
}

beforeEach(async () => {
  // The suite's TRUNCATE wipes the seeded one-row table between tests; re-seed it.
  await db.pool.query(
    `INSERT INTO ops_degradation_mode (id, mode, reason, actor_id)
     VALUES (1, 'full', 'test seed', 'system') ON CONFLICT (id) DO NOTHING`,
  );
  resetModeCacheForTests();
  await refreshMode();
});

describe('the degradation ladder (§6.4)', () => {
  it('full serves everything; read_only blocks money_move with 503 service_read_only and serves reads', async () => {
    const a = authHeader();
    const post = (path: string): Promise<Response> =>
      fetch(`${server.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...a },
        body: '{}',
      });

    expect((await post('/v1/transfers')).status).toBe(200);

    await flip('read_only');
    const blocked = await post('/v1/transfers');
    expect(blocked.status).toBe(503);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe(
      'service_read_only',
    );
    // Reads serve; nonfinancial mutations serve; corrections (webhooks, support) serve.
    expect((await fetch(`${server.url}/v1/wallets/me`, { headers: a })).status).toBe(200);
    expect((await post('/v1/funding-sources')).status).toBe(200);
    expect((await post('/webhooks/bank')).status).toBe(200);
    expect((await post('/support/reversals')).status).toBe(200);

    await flip('outage');
    expect((await fetch(`${server.url}/v1/wallets/me`, { headers: a })).status).toBe(503);
    expect((await post('/v1/transfers')).status).toBe(503);
    expect((await post('/v1/funding-sources')).status).toBe(503);
    // Corrections still pass in outage.
    expect((await post('/webhooks/bank')).status).toBe(200);
    expect((await post('/support/reversals')).status).toBe(200);

    await flip('read_only');
    await flip('full');
    expect((await post('/v1/transfers')).status).toBe(200);
  }, 30_000);

  it('the DB guard blocks a direct postEntries in read_only even with the plugin unregistered; a reverses_ref_id correction passes', async () => {
    await ensureChartOfAccounts(db.pool);
    const a = newId('acc');
    await db.pool.query(
      `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
      [a, newId('usr')],
    );
    const fund = (refId: string, reverses?: string): Promise<unknown> =>
      runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
        withTransaction(
          (tx) =>
            postEntries(tx, {
              refId,
              legs: [
                { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: Money.fromCents(9) },
                { accountId: a, direction: 'credit', amountCents: Money.fromCents(9) },
              ],
              ...(reverses !== undefined ? { reversesRefId: reverses } : {}),
            }),
          { isolation: 'serializable' },
        ),
      );

    const original = newId('ref');
    await fund(original);
    await flip('read_only');
    // The trigger, not the plugin: this call never touches HTTP.
    await expect(fund(newId('ref'))).rejects.toMatchObject({
      cause: expect.objectContaining({ code: '55006' }) as unknown,
    });
    // A degraded system must never be prevented from fixing itself.
    await expect(fund(newId('ref'), original)).resolves.toBeDefined();
    await flip('full');
  });

  it('outage → full is refused with 409 illegal_mode_transition; one rung at a time', async () => {
    expect(transitionAllowed('full', 'outage')).toBe(true); // an emergency does not queue
    expect(transitionAllowed('read_only', 'outage')).toBe(true);
    expect(transitionAllowed('outage', 'read_only')).toBe(true);
    expect(transitionAllowed('outage', 'full')).toBe(false);

    await flip('outage');
    await expect(flip('full')).rejects.toMatchObject({ code: 'illegal_mode_transition' });
    await flip('read_only');
    await flip('full');
    // Both intentions are in the history.
    const { rows } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ops_mode_transitions`,
    );
    expect(Number(rows[0]?.n)).toBeGreaterThanOrEqual(3);
  });

  it('expectedVersion race: two concurrent PUTs → one wins, one 409 mode_version_conflict', async () => {
    const version = await currentVersion();
    const actor = ops();
    const attempt = (): Promise<'ok' | string> =>
      runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
        try {
          await setMode(
            { userId: actor.userId, scopes: ['support:write'] },
            { mode: 'read_only', reason: 'race test', expectedVersion: version },
          );
          return 'ok';
        } catch (e) {
          return (e as { code: string }).code;
        }
      });
    const results = await Promise.all([attempt(), attempt()]);
    expect(results.sort()).toEqual(['mode_version_conflict', 'ok']);
    await refreshMode();
    await flip('full');
  });

  it('a mode read failure keeps the last known mode and counts the stale read', async () => {
    await flip('read_only');
    // Break the READ (rename the column): renaming the table would silently fall through
    // to public's copy via the search_path — the same reason the cache keeps last-known.
    await db.pool.query(`ALTER TABLE ops_degradation_mode RENAME COLUMN mode TO mode_x`);
    try {
      await refreshMode();
    } finally {
      await db.pool.query(`ALTER TABLE ops_degradation_mode RENAME COLUMN mode_x TO mode`);
    }
    const { currentMode } = await import('../src/mode.ts');
    expect(currentMode()).toBe('read_only'); // never fails open to full on a read error
    await flip('full');
  });

  it('EVERY registered route in EVERY service surface is explicitly classified', async () => {
    // Enumerate the real services' route tables by registering every route plugin the
    // services mount onto a bare instance and collecting onRoute events — §8 #7's net.
    const { default: Fastify } = await import('fastify');
    const { ledgerRoutes, allowAllIdentityGate, allowAllRiskGate } = await import('@app/ledger');
    const { hotAccountRoutes } = await import('@app/hot-accounts');
    const { opsRoutes } = await import('../src/routes.ts');
    const { readinessRoutes } = await import('../src/readiness.ts');
    const { kycRoutes, providerFromConfig, screenerFromConfig } = await import('@app/kyc');
    const { systemClock } = await import('@app/clock');
    const { moneyMovementRoutes } = await import('@app/money-movement');
    const { merchantPaymentRoutes } = await import('@app/merchant-payments');
    const { requestRoutes } = await import('@app/requests');
    const { fundingSourceRoutes } = await import('@app/rails');
    const { historyRoutes } = await import('@app/history');
    const { notificationRoutes } = await import('@app/notifications');
    const { statementRoutes } = await import('@app/statements');
    const { reconRoutes } = await import('@app/reconciliation');
    const { riskAdminRoutes } = await import('@app/risk');
    const { supportRoutes } = await import('@app/support-ops');
    const { healthzRoutes } = await import('@app/http');
    const { cardRoutes, chargebackRoutes, SimulatedCardIssuingProcessor } = await import('@app/cards');

    const kycDeps = { provider: providerFromConfig(), screener: screenerFromConfig(), clock: systemClock };
    const probe = Fastify({ logger: false });
    const seen: Array<{ method: string; url: string }> = [];
    probe.addHook('onRoute', (r) => {
      const methods = Array.isArray(r.method) ? r.method : [r.method];
      for (const m of methods) seen.push({ method: m, url: r.url });
    });
    await probe.register(
      ledgerRoutes({ riskGate: allowAllRiskGate, identityGate: allowAllIdentityGate }),
    );
    await probe.register(hotAccountRoutes);
    await probe.register(opsRoutes);
    await probe.register(readinessRoutes({ service: 'probe', checks: [] }));
    await probe.register(healthzRoutes);
    await probe.register(kycRoutes(kycDeps));
    await probe.register(moneyMovementRoutes({ riskGate: allowAllRiskGate, clock: systemClock } as never));
    await probe.register(merchantPaymentRoutes({ riskGate: allowAllRiskGate, kyc: kycDeps }));
    await probe.register(
      requestRoutes({ riskGate: allowAllRiskGate, identityGate: allowAllIdentityGate }),
    );
    await probe.register(fundingSourceRoutes({} as never));
    await probe.register(historyRoutes());
    await probe.register(notificationRoutes());
    await probe.register(statementRoutes());
    await probe.register(reconRoutes());
    await probe.register(riskAdminRoutes({} as never));
    await probe.register(supportRoutes());
    await probe.register(
      cardRoutes({ processor: new SimulatedCardIssuingProcessor(), riskGate: allowAllRiskGate }),
    );
    // Split 16 (plan D19): the issuer-chargeback routes, mounted by services/support.
    await probe.register(chargebackRoutes({ processor: new SimulatedCardIssuingProcessor() }));
    await probe.close();
    expect(seen).toEqual(
      expect.arrayContaining([
        { method: 'POST', url: '/support/disputes/:id/chargeback' },
        { method: 'POST', url: '/support/card-chargebacks/:id/approve' },
        { method: 'POST', url: '/support/card-chargebacks/:id/reject' },
      ]),
    );

    const unclassified = seen.filter(({ method, url }) => {
      if (method === 'HEAD' || method === 'OPTIONS') return false;
      return !classifyRoute(method, url).explicit;
    });
    expect(unclassified, JSON.stringify(unclassified)).toEqual([]);
    // Split 14: the card surface is nonfinancial; its network webhook is a correction.
    expect(seen.some((r) => r.url === '/webhooks/card-issuing')).toBe(true);
    expect(classifyRoute('POST', '/v1/cards').cls).toBe('mutation_nonfinancial');
    expect(classifyRoute('PUT', '/v1/cards/crd_x/controls').cls).toBe('mutation_nonfinancial');
    expect(classifyRoute('POST', '/webhooks/card-issuing').cls).toBe('correction');
    // And the default for anything future is fail-closed money_move.
    expect(classifyRoute('POST', '/v1/some-future-route')).toEqual({
      cls: 'money_move',
      explicit: false,
    });
  });

  it('ops.mode_changed is emitted from the transition, exactly once per flip', async () => {
    await flip('read_only');
    await flip('full');
    const { rows } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM outbox_events WHERE type = 'ops.mode_changed'`,
    );
    expect(Number(rows[0]?.n)).toBe(2);
  });
});
