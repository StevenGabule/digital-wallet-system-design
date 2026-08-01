/**
 * §9.2's headline shape — a REAL top-up end to end (04's simulated rail, real signed
 * webhook, 05's worker) with 13's plugin on the edge and the catch-all consumer behind the
 * bus: the API trace, the webhook's fresh trace, the saga anchor, the rejoin link, and the
 * audit rows for BOTH postings.
 *
 * The §6.1 conformance fix (plan D19) is load-bearing here: the saga persists the
 * originating request's correlation id, the worker and the webhook-apply re-enter it, and
 * the audit rows for BOTH postings therefore carry the one id the client holds.
 */
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 90_000 });
import { resetConfigWith, sqs } from '@app/config';
import { newId } from '@app/core';
import { query } from '@app/db';
import {
  authHeader,
  idempotencyHeader,
  useTestDynamoTable,
  useTestSchema,
  useTestServer,
} from '@app/test-support';
import { allowAllRiskGate, ensureChartOfAccounts } from '@app/ledger';
import { makeSimControl, type SimControl } from '@app/rails/control';
import { SimulatedBankRail, SimulatedCardRail } from '@app/rails/sim';
import { railId } from '../../rails/src/ids.ts';
import { moneyMovementRoutes } from '@app/money-movement';
import { drainWebhookEvents, runDueSagas } from '@app/money-movement';
import { observabilityPlugin } from '../src/api-plugin.ts';
import { consumeObservabilityOnce, ensureOpsQueue, OPS_QUEUE } from '../src/consumer.ts';
import { flushSpans, resolveAnchor } from '../src/tracing.ts';
import { opsQuery } from '../src/ops-db.ts';
import { refreshMode, resetModeCacheForTests } from '../src/mode.ts';

const db = useTestSchema();
useTestDynamoTable();

const sim: SimControl = makeSimControl();
const bank = new SimulatedBankRail({ clock: sim.clock });
const card = new SimulatedCardRail({ clock: sim.clock });
const deps = { bank, card };
const server = useTestServer(async (fastify) => {
  await fastify.register(observabilityPlugin);
  await fastify.register(moneyMovementRoutes({ riskGate: allowAllRiskGate, clock: sim.clock }));
});

beforeAll(async () => {
  await resetConfigWith({
    RAIL_WEBHOOK_BASE_URL: server.url,
    READ_SIDE_QUEUE_SUFFIX: `-${db.schema.replaceAll('_', '')}`,
  });
  await ensureOpsQueue();
});
afterAll(async () => {
  await resetConfigWith({ RAIL_WEBHOOK_BASE_URL: '', READ_SIDE_QUEUE_SUFFIX: '' });
});

beforeEach(async () => {
  await sim.resetAll();
  const now = await sim.clock.now();
  const tuesday = new Date(now);
  tuesday.setUTCHours(16, 0, 0, 0);
  do {
    tuesday.setUTCDate(tuesday.getUTCDate() + 1);
  } while (new Date(`${tuesday.toISOString().slice(0, 10)}T12:00:00Z`).getUTCDay() !== 2);
  await sim.clock.setTo(tuesday);
  await ensureChartOfAccounts(db.pool);
  resetModeCacheForTests();
  await db.pool.query(
    `INSERT INTO ops_degradation_mode (id, mode, reason, actor_id)
     VALUES (1, 'full', 'test seed', 'system') ON CONFLICT (id) DO NOTHING`,
  );
  await refreshMode();
});

async function tick(times = 3): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await drainWebhookEvents();
    await runDueSagas(deps, { batchSize: 50 });
  }
}

/** Push this schema's REAL outbox rows through the catch-all consumer, as the bus would. */
async function relayOutboxToOps(): Promise<void> {
  const { SendMessageCommand, GetQueueUrlCommand } = await import('@aws-sdk/client-sqs');
  const { QueueUrl } = await sqs().send(new GetQueueUrlCommand({ QueueName: OPS_QUEUE() }));
  const { rows } = await query<{
    event_id: string;
    type: string;
    aggregate_id: string;
    payload: unknown;
    correlation_id: string;
    created_at: Date;
    seq: string;
  }>(`SELECT event_id, type, aggregate_id, payload, correlation_id, created_at, seq::text FROM outbox_events ORDER BY seq`);
  for (const row of rows) {
    await sqs().send(
      new SendMessageCommand({
        QueueUrl: QueueUrl ?? '',
        MessageBody: JSON.stringify({
          detail: {
            eventId: row.event_id,
            type: row.type,
            aggregateId: row.aggregate_id,
            payload: row.payload,
            correlationId: row.correlation_id,
            occurredAt: row.created_at.toISOString(),
            eventSeq: Number(row.seq),
          },
        }),
      }),
    );
  }
  for (let i = 0; i < 30; i += 1) {
    const round = await consumeObservabilityOnce({ waitSeconds: 1 });
    if (round.received === 0) break;
  }
}

describe('the top-up ride-along (§9.2)', () => {
  it('a real top-up settles; the traces, the anchor, the rejoin and both audited postings line up', async () => {
    // Party with an instant bank funding source.
    const userId = newId('usr');
    await db.pool.query(
      `INSERT INTO kyc_profiles (subject_id, subject_type, status, decided_at, screened_list_version)
       VALUES ($1, 'user', 'approved', now(), 'v-test')`,
      [userId],
    );
    const walletId = newId('acc');
    await db.pool.query(
      `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
      [walletId, userId],
    );
    const fsId = railId('fs');
    await db.pool.query(
      `INSERT INTO funding_sources (id, user_id, kind, provider, provider_token,
         bank_account_type, institution_name, rdfi_routing, last4, status, verification_method, verified_at)
       VALUES ($1, $2, 'bank', 'aggregator', $3, 'checking', 'First Example Bank', '011000015',
               '6789', 'active', 'instant', now())`,
      [fsId, userId, `agtok_${fsId.slice(3, 27)}`],
    );
    const auth = authHeader({ userId, scopes: ['wallet:read', 'wallet:write'] });

    // ── The originating request, through 13's plugin: correlation C, trace T1.
    const res = await fetch(`${server.url}/v1/topups`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth, ...idempotencyHeader() },
      body: JSON.stringify({ fundingSourceId: fsId, amountCents: 5_000, currency: 'USD' }),
    });
    expect(res.status).toBe(202);
    const { sagaId } = (await res.json()) as { sagaId: string };
    const originCorrelation = res.headers.get('x-correlation-id') ?? '';
    expect(originCorrelation).toMatch(/^req_/);

    await tick(); // submit + post_pending (the PENDING posting)
    await sim.clock.advance({ businessDays: 1 }); // the rail settles → REAL signed webhook
    await tick(); // webhook applied → settle posting
    const { rows: saga } = await query<{ status: string }>(
      `SELECT status FROM money_sagas WHERE id = $1`,
      [sagaId],
    );
    expect(saga[0]?.status).toBe('settled');

    await flushSpans();
    await relayOutboxToOps();
    await flushSpans();

    // ── T1: the API request's root span carries C.
    const { rows: apiSpans } = await opsQuery<{ trace_id: string; name: string }>(
      `SELECT trace_id, name FROM ops_spans WHERE correlation_id = $1 AND name LIKE 'POST %'`,
      [originCorrelation],
    );
    expect(apiSpans.length).toBeGreaterThanOrEqual(1);

    // ── The webhook arrived as its own REQUEST with a FRESH correlation (§6.1's rule) and
    //    its own trace — distinct from T1.
    const { rows: webhookSpans } = await opsQuery<{ trace_id: string; correlation_id: string }>(
      `SELECT trace_id, correlation_id FROM ops_spans WHERE name LIKE 'POST /webhooks%'`,
    );
    expect(webhookSpans.length).toBeGreaterThanOrEqual(1);
    expect(webhookSpans.every((w) => w.correlation_id !== originCorrelation)).toBe(true);

    // ── The saga anchor exists; its correlation is the chain 05's events carried.
    const anchor = await resolveAnchor('saga_id', sagaId);
    expect(anchor).toBeDefined();

    // ── The rejoin: rail.event.received joined the webhook chain to the anchor's origin.
    const { rows: rejoin } = await opsQuery<{
      links: Array<{ traceId: string; reason: string }>;
      attributes: { originCorrelationId?: string };
    }>(`SELECT links, attributes FROM ops_spans WHERE name = 'webhook.rejoin'`);
    expect(rejoin.length).toBeGreaterThanOrEqual(1);
    expect(rejoin[0]?.attributes.originCorrelationId).toBe(anchor?.correlationId);

    // ── N8 on both postings: pending and settle each audited, attributed, chained.
    const { rows: refs } = await query<{ ref_id: string; n: string }>(
      `SELECT e.ref_id, count(*)::text AS n FROM ledger_entries e GROUP BY e.ref_id`,
    );
    expect(refs.length).toBeGreaterThanOrEqual(2); // the pending posting and its settle
    for (const ref of refs) {
      const { rows: audited } = await query<{ n: string; unattributed: string }>(
        `SELECT count(*)::text AS n,
                count(*) FILTER (WHERE actor_kind = 'unattributed')::text AS unattributed
           FROM audit.ledger_mutations WHERE ref_id = $1`,
        [ref.ref_id],
      );
      expect(Number(audited[0]?.n), ref.ref_id).toBe(Number(ref.n));
      expect(Number(audited[0]?.unattributed)).toBe(0);
    }

    // ── §6.1 holds end to end: ONE correlation — the id the client's 202 carried — on
    //    every audit row of every posting in the chain, worker turns and webhook apply
    //    included. Never re-minted mid-chain.
    const { rows: auditCorrs } = await query<{ correlation_id: string }>(
      `SELECT DISTINCT correlation_id FROM audit.ledger_mutations
        WHERE subject_kind = 'ledger_entry' AND chain_key LIKE current_schema() || ':%'`,
    );
    expect(auditCorrs).toEqual([{ correlation_id: originCorrelation }]);
    // And the saga's outbox events from worker turns carry it too.
    const { rows: eventCorrs } = await query<{ n: string }>(
      `SELECT count(DISTINCT correlation_id)::text AS n FROM outbox_events
        WHERE type IN ('topup.pending', 'topup.settled', 'ledger.posted')`,
    );
    expect(eventCorrs[0]?.n).toBe('1');
  });
});
