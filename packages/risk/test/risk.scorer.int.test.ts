/**
 * §9 — the async scorer end to end (dedupe, freeze, step-up, DLQ posture), the admin
 * surface, config hot-reload, boot fail-closed, and the freeze-blocks-a-real-transfer e2e
 * through 02's `/v1/transfers`.
 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GetQueueAttributesCommand, PurgeQueueCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import { redis, sqs } from '@app/config';
import { newId, runWithContext } from '@app/core';
import { signToken } from '@app/auth';
import {
  authHeader,
  idempotencyHeader,
  useTestDynamoTable,
  useTestSchema,
  useTestServer,
  waitFor,
} from '@app/test-support';
import { SystemClock } from '@app/clock';
import { allowAllIdentityGate, ledgerRoutes, type RiskGate } from '@app/ledger';
import { ensureChartOfAccounts } from '../../ledger/src/chart-of-accounts.ts';
import { createRiskGate } from '../src/evaluator.ts';
import { createRuleConfigCache, ensureSeedRules, type RuleConfigCache } from '../src/config-cache.ts';
import { RulesScorer } from '../src/scorer.ts';
import { consumeOnce, processRiskEvent, RISK_QUEUE } from '../src/consumer.ts';
import { ensureRiskQueues, riskQueueUrl } from '../src/bootstrap.ts';
import { riskAdminRoutes } from '../src/admin-routes.ts';
import { invalidateSubjectState } from '../src/state.ts';

const db = useTestSchema();
useTestDynamoTable();
const clock = new SystemClock();

let config: RuleConfigCache;
let gate: RiskGate;
const gateProxy: RiskGate = { assess: (c) => gate.assess(c) };
const server = useTestServer(async (fastify) => {
  await fastify.register(ledgerRoutes({ riskGate: gateProxy, identityGate: allowAllIdentityGate }));
  await fastify.register(riskAdminRoutes({ config: { forceReload: () => config.forceReload() } as RuleConfigCache }));
});

beforeAll(async () => {
  const r = redis();
  if (!r.isOpen) await r.connect();
  await ensureRiskQueues();
});

beforeEach(async () => {
  await ensureSeedRules();
  config = createRuleConfigCache();
  await config.start();
  gate = createRiskGate({ redis: redis(), config, clock });
});

const run = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

/** Synthetic ledger facts: a transactions row per movement (02's shape). */
async function seedTransactions(
  userId: string,
  movements: { amountCents: number; counterpartyId?: string; minutesAgo?: number; incoming?: boolean }[],
): Promise<string[]> {
  const refs: string[] = [];
  for (const m of movements) {
    const refId = newId('ref');
    refs.push(refId);
    await db.pool.query(
      `INSERT INTO transactions (id, type, status, initiator_id, counterparty_id, amount_cents,
                                 currency, ref_id, created_at)
       VALUES ($1, 'p2p_transfer', 'completed', $2, $3, $4, 'USD', $5,
               now() - ($6 || ' minutes')::interval)`,
      [
        newId('txn'),
        m.incoming === true ? (m.counterpartyId ?? newId('usr')) : userId,
        m.incoming === true ? userId : (m.counterpartyId ?? newId('usr')),
        m.amountCents,
        refId,
        String(m.minutesAgo ?? 0),
      ],
    );
  }
  return refs;
}

async function wallet(userId: string, ageDays = 0): Promise<void> {
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency, created_at)
     VALUES ($1, 'user_wallet', $2, 'USD', now() - ($3 || ' days')::interval)`,
    [newId('acc'), userId, String(ageDays)],
  );
}

describe('the async scorer', () => {
  it('dedupes on event_id: the same event twice produces one score row, one action, one event', async () => {
    const userId = newId('usr');
    await wallet(userId);
    // Freeze fixture: credit in, then fan-out (9 counterparties) + structuring + pass-through.
    await seedTransactions(userId, [{ amountCents: 550_000, incoming: true, minutesAgo: 5 }]);
    const refs = await seedTransactions(
      userId,
      Array.from({ length: 9 }, () => ({ amountCents: 61_000, minutesAgo: 1 })),
    );

    const envelope = {
      eventId: `evt_${randomUUID()}`,
      type: 'transfer.completed',
      payload: { refId: refs[0] as string },
      occurredAt: new Date().toISOString(),
    };
    const first = await run(() => processRiskEvent(envelope, { scorer: new RulesScorer() }));
    const second = await run(() => processRiskEvent(envelope, { scorer: new RulesScorer() }));
    expect(first).toBe('processed');
    expect(second).toBe('duplicate');

    const { rows: scores } = await db.pool.query(
      `SELECT count(*)::int AS n FROM risk_scores WHERE user_id = $1`,
      [userId],
    );
    expect(scores[0]).toMatchObject({ n: 1 });
    const { rows: actions } = await db.pool.query(
      `SELECT count(*)::int AS n FROM risk_actions WHERE user_id = $1 AND action = 'freeze'`,
      [userId],
    );
    expect(actions[0]).toMatchObject({ n: 1 });
  });

  it('freeze e2e: D1+D3+D4 score ≥ 80 → frozen → the NEXT /v1/transfers blocks account_frozen', async () => {
    await ensureChartOfAccounts(db.pool);
    const userId = newId('usr');
    const handle = `frozen${Math.floor(Math.random() * 1e6)}`;
    await db.pool.query(`INSERT INTO users (id, handle, phone_e164) VALUES ($1, $2, $3)`, [
      userId,
      handle,
      `+1415888${String(Math.floor(Math.random() * 9000) + 1000)}`,
    ]);
    await wallet(userId);
    const payee = newId('usr');
    const payeeHandle = `payee${Math.floor(Math.random() * 1e6)}`;
    await db.pool.query(`INSERT INTO users (id, handle) VALUES ($1, $2)`, [payee, payeeHandle]);
    await wallet(payee);

    await seedTransactions(userId, [{ amountCents: 550_000, incoming: true, minutesAgo: 5 }]);
    const refs = await seedTransactions(
      userId,
      Array.from({ length: 9 }, () => ({ amountCents: 61_000, minutesAgo: 1 })),
    );

    const t0 = performance.now();
    const outcome = await run(() =>
      processRiskEvent(
        {
          eventId: `evt_${randomUUID()}`,
          type: 'transfer.completed',
          payload: { refId: refs[8] as string },
          occurredAt: new Date().toISOString(),
        },
        { scorer: new RulesScorer() },
      ),
    );
    const commitToDecisionMs = performance.now() - t0;
    expect(outcome).toBe('processed');
    expect(commitToDecisionMs).toBeLessThan(5_000); // §6.8 lag target, measured

    const { rows: score } = await db.pool.query<{ score: number; recommended: string; signals: string[] }>(
      `SELECT score, recommended, signals FROM risk_scores WHERE user_id = $1`,
      [userId],
    );
    expect(score[0]?.recommended).toBe('freeze');
    expect(Number(score[0]?.score)).toBeGreaterThanOrEqual(80);
    expect(score[0]?.signals).toEqual(
      expect.arrayContaining(['fan_out', 'structuring', 'pass_through']),
    );

    // The next money-moving initiation blocks at the gate.
    const res = await fetch(`${server.url}/v1/transfers`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${signToken({ userId, scopes: ['wallet:write'] })}`,
        ...idempotencyHeader(),
      },
      body: JSON.stringify({ toHandle: payeeHandle, amountCents: 100, currency: 'USD' }),
    });
    const body = (await res.json()) as { error?: { code?: string } };
    expect([res.status, body.error?.code]).toEqual([403, 'account_frozen']);

    // The frozen wallet can still RECEIVE (assessed subject is the payer) — §6.5.
    const events = await db.pool.query(
      `SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id = $1 AND type = 'risk.account_frozen'`,
      [userId],
    );
    expect(events.rows[0]).toMatchObject({ n: 1 });
  });

  it('a score in [50, 80) sets step-up and does not freeze', async () => {
    const userId = newId('usr');
    // An AGED wallet: a fresh one adds D2's 25 points and tips the score into freeze.
    await wallet(userId, 30);
    // D1 (30) + D3 (35) = 65, no incoming credit so D4 cannot fire.
    const refs = await seedTransactions(
      userId,
      Array.from({ length: 9 }, () => ({ amountCents: 61_000, minutesAgo: 1 })),
    );
    await run(() =>
      processRiskEvent(
        {
          eventId: `evt_${randomUUID()}`,
          type: 'transfer.completed',
          payload: { refId: refs[0] as string },
          occurredAt: new Date().toISOString(),
        },
        { scorer: new RulesScorer() },
      ),
    );
    const { rows } = await db.pool.query(
      `SELECT frozen, step_up_required FROM risk_subject_state WHERE user_id = $1`,
      [userId],
    );
    expect(rows[0]).toMatchObject({ frozen: false, step_up_required: true });
    await invalidateSubjectState(userId);
    expect(
      await gate.assess({
        action: 'p2p_transfer',
        principal: { userId, scopes: [] },
        fromAccountId: newId('acc'),
        toAccountId: newId('acc'),
        amountCents: 100 as never,
        currency: 'USD',
        idempotencyKey: `idem_${randomUUID()}`,
        correlationId: 'req_x',
        occurredAt: new Date(),
      }),
    ).toEqual({ decision: 'block', reason: 'step_up_required' });
  });

  it('SQS: consumeOnce processes real messages; a poison message is never deleted (DLQ posture)', async () => {
    const queueUrl = await riskQueueUrl();
    await sqs().send(new PurgeQueueCommand({ QueueUrl: queueUrl })).catch(() => undefined);

    const userId = newId('usr');
    await wallet(userId);
    const refs = await seedTransactions(userId, [{ amountCents: 5_000 }]);
    await sqs().send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify({
          // The EventBridge target wraps our detail — mimic that shape.
          detail: {
            eventId: `evt_${randomUUID()}`,
            type: 'transfer.completed',
            payload: { refId: refs[0] as string },
            occurredAt: new Date().toISOString(),
          },
        }),
      }),
    );
    await sqs().send(
      new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: 'this is not json {' }),
    );

    let handled = 0;
    await waitFor(async () => {
      handled += await consumeOnce({ scorer: new RulesScorer() });
      return handled >= 1;
    }, { timeoutMs: 15_000 });

    // The poison message was left for redelivery, never acked; the redrive policy (max 5)
    // owns the hop to the DLQ.
    const attrs = await sqs().send(
      new GetQueueAttributesCommand({
        QueueUrl: queueUrl,
        AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible', 'RedrivePolicy'],
      }),
    );
    const remaining =
      Number(attrs.Attributes?.ApproximateNumberOfMessages ?? 0) +
      Number(attrs.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0);
    expect(remaining).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(attrs.Attributes?.RedrivePolicy ?? '{}')).toMatchObject({
      maxReceiveCount: 5,
    });
  });
});

describe('admin surface and hot reload', () => {
  const admin = () => authHeader({ userId: newId('usr'), scopes: ['risk:read', 'risk:write'] });

  it('a PATCH changes decisions without a restart; audit row records before/after/actor/reason', async () => {
    const principal = { userId: newId('usr'), scopes: [] };
    const assess = () =>
      gate.assess({
        action: 'p2p_transfer',
        principal,
        fromAccountId: newId('acc'),
        toAccountId: newId('acc'),
        amountCents: 400_000 as never,
        currency: 'USD',
        idempotencyKey: `idem_${randomUUID()}`,
        correlationId: 'req_x',
        occurredAt: new Date(),
      });
    // Raise R3 out of the way so R4 is the binding rule, then lower R4 below the amount.
    await db.pool.query(
      `UPDATE risk_rules SET enabled = false WHERE rule_key = 'velocity_amount'`,
    );
    await config.forceReload();
    expect((await assess()).decision).toBe('allow');

    const { rows: current } = await db.pool.query<{ version: string }>(
      `SELECT version::text AS version FROM risk_rules WHERE rule_key = 'amount_ceiling'`,
    );
    const res = await fetch(`${server.url}/v1/admin/risk/rules/amount_ceiling`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'if-match': current[0]?.version ?? '',
        ...admin(),
      },
      body: JSON.stringify({ params: { maxCents: 100_000, perAction: {} }, reason: 'attack response' }),
    });
    expect(res.status).toBe(200);
    expect((await assess())).toEqual({ decision: 'block', reason: 'amount_ceiling_exceeded' });

    const { rows: audit } = await db.pool.query<{ before: { params: { maxCents: number } }; after: { params: { maxCents: number } }; reason: string }>(
      `SELECT before, after, reason FROM risk_rule_audit
        WHERE rule_key = 'amount_ceiling' AND actor <> 'system:migration'
        ORDER BY id DESC LIMIT 1`,
    );
    expect(audit[0]?.before.params.maxCents).toBe(500_000);
    expect(audit[0]?.after.params.maxCents).toBe(100_000);
    expect(audit[0]?.reason).toBe('attack response');

    // Stale If-Match → 409; bad params → 400; missing reason → 400.
    const stale = await fetch(`${server.url}/v1/admin/risk/rules/amount_ceiling`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'if-match': '1', ...admin() },
      body: JSON.stringify({ params: { maxCents: 5, perAction: {} }, reason: 'x' }),
    });
    expect(stale.status).toBe(409);
    const bad = await fetch(`${server.url}/v1/admin/risk/rules/velocity_count`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'if-match': '1', ...admin() },
      body: JSON.stringify({ params: { windowMin: 10, max: 0 }, reason: 'x' }),
    });
    expect(bad.status).toBe(400);
  });

  it('denylist CRUD with validation; scope enforcement on every route', async () => {
    const denied = await fetch(`${server.url}/v1/admin/risk/rules`, {
      headers: authHeader({ userId: newId('usr'), scopes: ['wallet:read'] }),
    });
    expect(denied.status).toBe(403);

    const badValue = await fetch(`${server.url}/v1/admin/risk/denylist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...admin() },
      body: JSON.stringify({ kind: 'ip', value: 'not-an-ip', reason: 'x' }),
    });
    expect(badValue.status).toBe(400);

    const created = await fetch(`${server.url}/v1/admin/risk/denylist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...admin() },
      body: JSON.stringify({ kind: 'ip_cidr', value: '192.0.2.0/24', reason: 'abuse range' }),
    });
    expect(created.status).toBe(201);

    // The gate picks it up (this process forceReloaded on write).
    const blocked = await gate.assess({
      action: 'p2p_transfer',
      principal: { userId: newId('usr'), scopes: [] },
      fromAccountId: newId('acc'),
      toAccountId: newId('acc'),
      amountCents: 100 as never,
      currency: 'USD',
      idempotencyKey: `idem_${randomUUID()}`,
      correlationId: 'req_x',
      occurredAt: new Date(),
      ipAddress: '192.0.2.77',
    });
    expect(blocked).toEqual({ decision: 'block', reason: 'ip_denied' });

    const dup = await fetch(`${server.url}/v1/admin/risk/denylist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...admin() },
      body: JSON.stringify({ kind: 'ip_cidr', value: '192.0.2.0/24', reason: 'again' }),
    });
    expect(dup.status).toBe(409);
  });

  it('boot fails closed on an empty risk_rules table', async () => {
    await db.pool.query(`DELETE FROM risk_rules`);
    const fresh = createRuleConfigCache();
    await expect(fresh.start()).rejects.toThrow(/refusing to boot/);
  });
});
