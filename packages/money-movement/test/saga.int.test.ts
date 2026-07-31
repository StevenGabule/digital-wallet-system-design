/**
 * §9.2–§9.5 — both flows end to end against the REAL stack: 04's drivable rails deliver
 * REAL signed webhooks into 05's endpoint (RAIL_WEBHOOK_BASE_URL points at this suite's
 * server), the worker advances sagas, and the ledger sums to zero after every scenario.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Weekend-crossing business-day advances + real webhook round trips outgrow the 5 s default.
vi.setConfig({ testTimeout: 90_000 });
import { getConfig, resetConfigWith } from '@app/config';
import { newId, runWithContext, type Money } from '@app/core';
import { query, withTransaction } from '@app/db';
import {
  authHeader,
  idempotencyHeader,
  useTestDynamoTable,
  useTestSchema,
  useTestServer,
} from '@app/test-support';
import { allowAllRiskGate, ensureChartOfAccounts, postEntries, wholeLedgerSum } from '@app/ledger';
import { makeSimControl, type SimControl } from '@app/rails/control';
import { SimulatedBankRail, SimulatedCardRail } from '@app/rails/sim';
import { railId } from '../../rails/src/ids.ts';
import { moneyMovementRoutes } from '../src/routes.ts';
import { drainWebhookEvents, resolveIndeterminateSaga, runDueSagas } from '../src/worker.ts';
import { executeStep } from '../src/executor.ts';
import { startPayoutSaga } from '../src/start.ts';
import { loadSaga } from '../src/repo.ts';

const db = useTestSchema();
useTestDynamoTable();

const sim: SimControl = makeSimControl();
const bank = new SimulatedBankRail({ clock: sim.clock });
const card = new SimulatedCardRail({ clock: sim.clock });
const deps = { bank, card };
const server = useTestServer(
  moneyMovementRoutes({ riskGate: allowAllRiskGate, clock: sim.clock }),
);

beforeAll(async () => {
  // 04's pump delivers REAL signed webhooks into this suite's server.
  await resetConfigWith({ RAIL_WEBHOOK_BASE_URL: server.url });
});

afterAll(async () => {
  await resetConfigWith({ RAIL_WEBHOOK_BASE_URL: '' });
});

beforeEach(async () => {
  await sim.resetAll();
  // Pin mid-week (04's lesson): T+1/T+2 arithmetic must not silently cross a weekend.
  const now = await sim.clock.now();
  const tuesday = new Date(now);
  tuesday.setUTCHours(16, 0, 0, 0);
  do {
    tuesday.setUTCDate(tuesday.getUTCDate() + 1);
  } while (new Date(`${tuesday.toISOString().slice(0, 10)}T12:00:00Z`).getUTCDay() !== 2);
  await sim.clock.setTo(tuesday);
  await ensureChartOfAccounts(db.pool);
});

const run = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

/** Worker turns: drain webhooks, run due sagas — time-travel is DB-clock based. */
async function tick(nowOffsetMs = 0, times = 3): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await drainWebhookEvents();
    if (nowOffsetMs === 0) {
      await runDueSagas(deps, { batchSize: 50 });
    } else {
      const { rows } = await db.pool.query<{ now: Date }>(`SELECT now() AS now`);
      await runDueSagas(deps, {
        batchSize: 50,
        now: new Date((rows[0]?.now ?? new Date()).getTime() + nowOffsetMs),
      });
    }
  }
}

interface Party {
  userId: string;
  walletId: string;
  fsId: string;
  auth: Record<string, string>;
}

async function party(opts: { funded?: number; cardFs?: boolean } = {}): Promise<Party> {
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
  if (opts.funded !== undefined && opts.funded > 0) {
    await run(() =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: walletId, direction: 'credit', amountCents: opts.funded as Money },
              {
                accountId: 'acc_funding_clearing_usd',
                direction: 'debit',
                amountCents: opts.funded as Money,
              },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );
  }
  const fsId = railId('fs');
  if (opts.cardFs === true) {
    await db.pool.query(
      `INSERT INTO funding_sources (id, user_id, kind, provider, provider_token, card_brand,
         last4, exp_month, exp_year, status, verification_method, verified_at)
       VALUES ($1, $2, 'card', 'card_processor', $3, 'visa', '4242', 12, 2030, 'active', 'none', now())`,
      [fsId, userId, `cptok_${fsId.slice(3, 27)}`],
    );
  } else {
    await db.pool.query(
      `INSERT INTO funding_sources (id, user_id, kind, provider, provider_token,
         bank_account_type, institution_name, rdfi_routing, last4, status, verification_method, verified_at)
       VALUES ($1, $2, 'bank', 'aggregator', $3, 'checking', 'First Example Bank', '011000015',
               '6789', 'active', 'instant', now())`,
      [fsId, userId, `agtok_${fsId.slice(3, 27)}`],
    );
  }
  return {
    userId,
    walletId,
    fsId,
    auth: authHeader({ userId, scopes: ['wallet:read', 'wallet:write'] }),
  };
}

async function post(
  path: string,
  body: unknown,
  auth: Record<string, string>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${server.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth, ...idempotencyHeader() },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function balances(walletId: string): Promise<{ balance: number; pending: number; available: number }> {
  const { rows } = await db.pool.query<{ balance_cents: string; pending_cents: string }>(
    `SELECT balance_cents::text AS balance_cents, pending_cents::text AS pending_cents
       FROM accounts WHERE id = $1`,
    [walletId],
  );
  const balance = Number(rows[0]?.balance_cents ?? 0);
  const pending = Number(rows[0]?.pending_cents ?? 0);
  return { balance, pending, available: balance + Math.min(pending, 0) };
}

async function sagaStatus(sagaId: string): Promise<string> {
  return (await loadSaga(sagaId))?.status ?? 'missing';
}

async function assertLedgerSums(): Promise<void> {
  expect(await wholeLedgerSum()).toBe(0n); // N1, after every scenario
}

describe('top-up (F4)', () => {
  it('settles a bank top-up end to end: pending until the webhook, then available', async () => {
    const alice = await party();
    const res = await post('/v1/topups', { fundingSourceId: alice.fsId, amountCents: 5_000, currency: 'USD' }, alice.auth);
    expect(res.status, JSON.stringify(res.json)).toBe(202);
    const sagaId = res.json.sagaId as string;

    await tick(); // submit_rail + post_pending
    expect(await sagaStatus(sagaId)).toBe('pending_settlement');
    const mid = await balances(alice.walletId);
    expect(mid).toMatchObject({ pending: 5_000, available: 0 }); // reserved, not spendable

    await sim.clock.advance({ businessDays: 1 }); // 04 fires ach.settled → REAL webhook POST
    await tick();
    expect(await sagaStatus(sagaId)).toBe('settled');
    const after = await balances(alice.walletId);
    expect(after).toMatchObject({ available: 5_000, pending: 0 });

    const { rows } = await db.pool.query(
      `SELECT status FROM transactions WHERE id = (SELECT txn_id FROM money_sagas WHERE id = $1)`,
      [sagaId],
    );
    expect(rows[0]).toMatchObject({ status: 'completed' });

    const poll = await fetch(`${server.url}/v1/topups/${res.json.topupId as string}`, { headers: alice.auth });
    expect(((await poll.json()) as { status: string }).status).toBe('completed');
    await assertLedgerSums();
  });

  it('compensates a declined ACH pull: hold released, saga failed, no forward legs', async () => {
    const alice = await party();
    await sim.bank.program({ scope: 'fundingSource', id: alice.fsId }, { kind: 'fail', reason: 'invalid_routing' });
    const res = await post('/v1/topups', { fundingSourceId: alice.fsId, amountCents: 4_000, currency: 'USD' }, alice.auth);
    const sagaId = res.json.sagaId as string;

    await tick();
    expect(await sagaStatus(sagaId)).toBe('failed');
    const saga = await loadSaga(sagaId);
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM ledger_entries WHERE ref_id = $1`,
      [saga?.refId],
    );
    expect(rows[0]).toMatchObject({ n: 0 }); // the saga's own ref never posted
    await assertLedgerSums();
  });

  it('reverses an R01 return BEFORE settlement: released mirrors, no invented movement', async () => {
    const alice = await party();
    await sim.bank.program({ scope: 'fundingSource', id: alice.fsId }, { kind: 'return', code: 'R01' });
    const res = await post('/v1/topups', { fundingSourceId: alice.fsId, amountCents: 3_000, currency: 'USD' }, alice.auth);
    const sagaId = res.json.sagaId as string;

    await tick();
    expect(await sagaStatus(sagaId)).toBe('pending_settlement');
    await sim.clock.advance({ businessDays: 2 }); // R01 webhook
    await tick();
    expect(await sagaStatus(sagaId)).toBe('returned');
    expect((await balances(alice.walletId))).toMatchObject({ available: 0, pending: 0, balance: 0 });

    const saga = await loadSaga(sagaId);
    expect(saga?.railReturnCode).toBe('R01');
    expect(saga?.reversalRefId).toBeNull(); // pre-settlement: mirrors ARE the compensation
    await assertLedgerSums();
  });

  it('T10: a late return on a SPENT balance routes the shortfall to suspense (R3) and fires wallet.overdrawn', async () => {
    const alice = await party();
    const res = await post('/v1/topups', { fundingSourceId: alice.fsId, amountCents: 5_000, currency: 'USD' }, alice.auth);
    const sagaId = res.json.sagaId as string;
    await tick();
    await sim.clock.advance({ businessDays: 1 });
    await tick();
    expect(await sagaStatus(sagaId)).toBe('settled');

    // The user spends most of the settled balance before the return lands.
    await run(() =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: alice.walletId, direction: 'debit', amountCents: 4_000 as Money },
              { accountId: 'acc_payout_clearing_usd', direction: 'credit', amountCents: 4_000 as Money },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );

    const saga = await loadSaga(sagaId);
    await sim.bank.forceReturn(saga?.railReference ?? '', 'R10');
    await sim.clock.advance({ ms: 1000 });
    await tick();

    expect(await sagaStatus(sagaId)).toBe('returned');
    const wallet = await balances(alice.walletId);
    expect(wallet.balance).toBe(0); // never negative — R3
    const fresh = await loadSaga(sagaId);
    const { rows: reversal } = await db.pool.query<{ account_id: string; amount_cents: string }>(
      `SELECT account_id, amount_cents::text AS amount_cents FROM ledger_entries
        WHERE ref_id = $1 AND direction = 'debit' ORDER BY account_id`,
      [fresh?.reversalRefId],
    );
    expect(reversal.map((r) => [r.account_id, Number(r.amount_cents)])).toEqual(
      expect.arrayContaining([
        ['acc_suspense_usd', 4_000], // the receivable
        [alice.walletId, 1_000], // what the wallet could cover
      ]),
    );
    const { rows: reverses } = await db.pool.query(
      `SELECT count(*)::int AS n FROM ledger_entries WHERE ref_id = $1 AND reverses_ref_id = $2`,
      [fresh?.reversalRefId, fresh?.refId],
    );
    expect(Number((reverses[0] as { n: number }).n)).toBeGreaterThanOrEqual(3);

    const { rows: events } = await db.pool.query<{ payload: { shortfallCents: number } }>(
      `SELECT payload FROM outbox_events WHERE type = 'wallet.overdrawn' AND aggregate_id = $1`,
      [alice.userId],
    );
    expect(events[0]?.payload.shortfallCents).toBe(4_000);
    await assertLedgerSums();
  });

  it('abandons an indeterminate top-up at 15 minutes; a LATE settlement parks, ledger untouched', async () => {
    const alice = await party();
    await sim.bank.program({ scope: 'fundingSource', id: alice.fsId }, { kind: 'timeout' });
    const res = await post('/v1/topups', { fundingSourceId: alice.fsId, amountCents: 2_500, currency: 'USD' }, alice.auth);
    const sagaId = res.json.sagaId as string;

    // Exhaust the 6 submit attempts by advancing the worker's `now` past every backoff.
    for (let i = 1; i <= 7; i += 1) await tick(i * 60_000, 1);
    expect(await sagaStatus(sagaId)).toBe('rail_indeterminate');

    // Past the 15-minute deadline: automatic release (T15) — the safe side of §6.5.
    await tick(20 * 60_000);
    expect(await sagaStatus(sagaId)).toBe('failed');
    const { rows: abandoned } = await db.pool.query(
      `SELECT count(*)::int AS n FROM outbox_events WHERE type = 'topup.abandoned_indeterminate' AND aggregate_id = $1`,
      [sagaId],
    );
    expect(abandoned[0]).toMatchObject({ n: 1 });

    // Three hours later the rail claims it settled after all: park, post nothing (§6.6).
    const entriesBefore = await db.pool.query(`SELECT count(*)::int AS n FROM ledger_entries`);
    const saga = await loadSaga(sagaId);
    const { signRailWebhook } = await import('@app/rails');
    const body = JSON.stringify({
      eventId: `evt_late_${newId('evt').slice(4)}`,
      eventType: 'ach.settled',
      railOpId: saga?.railReference ?? 'unknown_ref',
      amountCents: 2_500,
    });
    const t = Math.floor((await sim.clock.now()).getTime() / 1000);
    const late = await fetch(`${server.url}/webhooks/ach-settlement`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-rail-signature': signRailWebhook(body, t, getConfig().rails.webhookSecret),
      },
      body,
    });
    expect(late.status).toBe(200);
    await tick();
    const { rows: parked } = await db.pool.query(
      `SELECT status, ignore_reason FROM webhook_events WHERE event_type = 'ach.settled'
        AND (saga_id = $1 OR saga_id IS NULL) ORDER BY received_at DESC LIMIT 1`,
      [sagaId],
    );
    expect(parked[0]).toMatchObject({ status: 'parked' });
    const entriesAfter = await db.pool.query(`SELECT count(*)::int AS n FROM ledger_entries`);
    expect(entriesAfter.rows[0]).toEqual(entriesBefore.rows[0]);
    await assertLedgerSums();
  });

  it('settles a card top-up (auth+capture in one step) and relays a chargeback without posting', async () => {
    const alice = await party({ cardFs: true });
    const res = await post('/v1/topups', { fundingSourceId: alice.fsId, amountCents: 7_500, currency: 'USD' }, alice.auth);
    const sagaId = res.json.sagaId as string;
    await tick();
    await sim.clock.advance({ businessDays: 1 });
    await tick();
    expect(await sagaStatus(sagaId)).toBe('settled');

    const saga = await loadSaga(sagaId);
    const { rows: capturedOp } = await db.pool.query<{ id: string }>(
      `SELECT id FROM rail_operations WHERE rail = 'card' AND ref_id = $1 AND kind = 'card_auth'`,
      [saga?.refId],
    );
    const entriesBefore = await db.pool.query(`SELECT count(*)::int AS n FROM ledger_entries`);
    await sim.card.chargeback(capturedOp[0]?.id ?? '', { reasonCode: '10.4', at: { days: 45 } });
    await sim.clock.advance({ days: 45 });
    await tick();

    const { rows: relay } = await db.pool.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM outbox_events WHERE type = 'card.chargeback.opened' AND aggregate_id = $1`,
      [sagaId],
    );
    expect(relay[0]?.payload).toMatchObject({ txnId: saga?.txnId, refId: saga?.refId, reasonCode: '10.4' });
    expect(await sagaStatus(sagaId)).toBe('settled'); // 10 owns what happens next
    const entriesAfter = await db.pool.query(`SELECT count(*)::int AS n FROM ledger_entries`);
    expect(entriesAfter.rows[0]).toEqual(entriesBefore.rows[0]);
    await assertLedgerSums();
  });
});

describe('cash-out (F5)', () => {
  it('settles end to end; an in-flight cash-out is NOT pending, it is gone from available', async () => {
    const alice = await party({ funded: 10_000 });
    const res = await post('/v1/withdrawals', { fundingSourceId: alice.fsId, amountCents: 6_000, currency: 'USD' }, alice.auth);
    expect(res.status).toBe(202);
    expect(res.json.pendingBalanceCents).toBe(0); // §5.2
    expect(res.json.availableBalanceCents).toBe(4_000);

    const sagaId = res.json.sagaId as string;
    await tick();
    await sim.clock.advance({ businessDays: 1 });
    await tick();
    expect(await sagaStatus(sagaId)).toBe('settled');
    expect(await balances(alice.walletId)).toMatchObject({ balance: 4_000, pending: 0 });
    await assertLedgerSums();
  });

  it('rejects an overdraft synchronously with 422 insufficient_funds and creates NO saga', async () => {
    const alice = await party({ funded: 5_000 });
    const res = await post('/v1/withdrawals', { fundingSourceId: alice.fsId, amountCents: 6_000, currency: 'USD' }, alice.auth);
    expect(res.status).toBe(422);
    expect((res.json.error as { code: string }).code).toBe('insufficient_funds');
    const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM money_sagas`);
    expect(rows[0]).toMatchObject({ n: 0 });
  });

  it('credits the wallet back on an R-code return after settlement — never negative', async () => {
    const alice = await party({ funded: 8_000 });
    const res = await post('/v1/withdrawals', { fundingSourceId: alice.fsId, amountCents: 8_000, currency: 'USD' }, alice.auth);
    const sagaId = res.json.sagaId as string;
    await tick();
    await sim.clock.advance({ businessDays: 1 });
    await tick();
    expect(await sagaStatus(sagaId)).toBe('settled');

    const saga = await loadSaga(sagaId);
    await sim.bank.forceReturn(saga?.railReference ?? '', 'R02');
    await sim.clock.advance({ ms: 1000 });
    await tick();
    expect(await sagaStatus(sagaId)).toBe('returned');
    expect(await balances(alice.walletId)).toMatchObject({ balance: 8_000, available: 8_000 });
    await assertLedgerSums();
  });

  it('C12: an indeterminate cash-out escalates to a HUMAN at 24h, hold intact; force_settle resumes it', async () => {
    const alice = await party({ funded: 9_000 });
    await sim.bank.program({ scope: 'fundingSource', id: alice.fsId }, { kind: 'timeout' });
    const res = await post('/v1/withdrawals', { fundingSourceId: alice.fsId, amountCents: 9_000, currency: 'USD' }, alice.auth);
    const sagaId = res.json.sagaId as string;

    for (let i = 1; i <= 7; i += 1) await tick(i * 60_000, 1);
    expect(await sagaStatus(sagaId)).toBe('rail_indeterminate');

    await tick(25 * 3_600_000); // past 24h: park, never auto-compensate
    expect(await sagaStatus(sagaId)).toBe('needs_operator');
    expect((await balances(alice.walletId)).available).toBe(0); // hold STILL in place
    const { rows: holds } = await db.pool.query<{ state: string; expires_at: Date }>(
      `SELECT state, expires_at FROM holds WHERE saga_id = $1`,
      [sagaId],
    );
    expect(holds[0]?.state).toBe('pending');

    // The operator finds the bank DID accept it: force_settle resumes the machine (C13).
    await sim.bank.setDefaultOutcome({ kind: 'settle' });
    await run(() =>
      resolveIndeterminateSaga({ sagaId, resolution: 'force_settle', actorId: 'usr_finops', note: 'bank portal shows accepted' }),
    );
    await tick(25 * 3_600_000 + 60_000, 2);
    // submit_rail already exhausted; force_settle re-enters at post_pending. The op row is
    // submitted_unknown, so post_pending proceeds against the recorded snapshot.
    expect(['pending_settlement', 'settled']).toContain(await sagaStatus(sagaId));
    const { rows: audit } = await db.pool.query(
      `SELECT resolution, resolved_by FROM money_sagas WHERE id = $1`,
      [sagaId],
    );
    expect(audit[0]).toMatchObject({ resolution: 'force_settle', resolved_by: 'usr_finops' });
    await assertLedgerSums();
  });

  it('runs a merchant payout on the identical machine with no consumer KYC', async () => {
    const merchant = await party({ funded: 0 });
    const payoutAcct = newId('acc');
    await db.pool.query(
      `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'merchant_payout', $2, 'USD')`,
      [payoutAcct, newId('mer')],
    );
    await run(() =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: payoutAcct, direction: 'credit', amountCents: 12_000 as Money },
              { accountId: 'acc_fee_revenue_usd', direction: 'debit', amountCents: 12_000 as Money },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );
    const saga = await run(() =>
      startPayoutSaga({
        actorId: 'mer_payout_batch',
        merchantPayoutAccountId: payoutAcct,
        fundingSourceId: merchant.fsId,
        amountCents: 12_000 as Money,
        currency: 'USD',
      }),
    );
    expect(saga.kind).toBe('merchant_payout');
    await tick();
    await sim.clock.advance({ businessDays: 1 });
    await tick();
    expect(await sagaStatus(saga.id)).toBe('settled');
    await assertLedgerSums();
  });
});

describe('idempotency, concurrency, crash recovery', () => {
  it('two concurrent POSTs with one Idempotency-Key create exactly one saga and one hold', async () => {
    const alice = await party();
    const key = idempotencyHeader();
    const body = JSON.stringify({ fundingSourceId: alice.fsId, amountCents: 5_000, currency: 'USD' });
    const results = await Promise.all(
      [0, 1].map(() =>
        fetch(`${server.url}/v1/topups`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...alice.auth, ...key },
          body,
        }),
      ),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses[0]).toBe(202);
    expect([200, 409]).toContain(statuses[1]); // replay or still-processing (M3)
    const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM money_sagas`);
    expect(rows[0]).toMatchObject({ n: 1 });
    const { rows: holds } = await db.pool.query(`SELECT count(*)::int AS n FROM holds`);
    expect(holds[0]).toMatchObject({ n: 1 });
  });

  it('two concurrent workers advance a saga exactly once: one success row, one rail submission', async () => {
    const alice = await party();
    const res = await post('/v1/topups', { fundingSourceId: alice.fsId, amountCents: 5_000, currency: 'USD' }, alice.auth);
    const sagaId = res.json.sagaId as string;

    await Promise.all([
      run(() => executeStep(sagaId, 'submit_rail', deps)),
      run(() => executeStep(sagaId, 'submit_rail', deps)),
    ]);
    const { rows: successes } = await db.pool.query(
      `SELECT count(*)::int AS n FROM saga_step_executions
        WHERE saga_id = $1 AND step = 'submit_rail' AND status = 'succeeded'`,
      [sagaId],
    );
    expect(successes[0]).toMatchObject({ n: 1 });
    const saga = await loadSaga(sagaId);
    const { rows: ops } = await db.pool.query(
      `SELECT count(*)::int AS n FROM rail_operations WHERE rail_idempotency_key = $1`,
      [saga?.railIdempotencyKey],
    );
    expect(ops[0]).toMatchObject({ n: 1 }); // the rail's key collapsed both physical calls
  });

  it('a crash between the rail call and recording resumes with the SAME key and ONE submission', async () => {
    const alice = await party();
    const res = await post('/v1/topups', { fundingSourceId: alice.fsId, amountCents: 5_000, currency: 'USD' }, alice.auth);
    const sagaId = res.json.sagaId as string;
    const saga = await loadSaga(sagaId);

    // Simulate the crash: the rail performed the work (op row committed by a doomed worker's
    // TX2 being lost is impossible — 04 writes the op in the SAME tx — so the crash shape
    // that exists is a `started` claim with no outcome).
    await run(() =>
      withTransaction(async (tx) => {
        await tx.query(
          `INSERT INTO saga_step_executions (saga_id, step, attempt, status, idempotency_key, request_hash)
           VALUES ($1, 'submit_rail', 1, 'started', $2, 'h-crash')`,
          [sagaId, saga?.railIdempotencyKey],
        );
      }),
    );
    // The resumed worker opens attempt 2 — hash guard compares against attempt 1's hash…
    // which was the crashed worker's. Keep it identical by recomputing the same way.
    await db.pool.query(
      `UPDATE saga_step_executions SET request_hash =
         (SELECT encode(sha256(convert_to(
            '{"step":"submit_rail","refId":"' || m.ref_id || '","amountCents":' || m.amount_cents ||
            ',"fundingSourceId":"' || m.funding_source_id || '"}', 'UTF8')), 'hex')
            FROM money_sagas m WHERE m.id = $1)
        WHERE saga_id = $1`,
      [sagaId],
    );
    await tick();
    expect(await sagaStatus(sagaId)).toBe('pending_settlement');
    const { rows: ops } = await db.pool.query(
      `SELECT count(*)::int AS n FROM rail_operations WHERE rail_idempotency_key = $1`,
      [saga?.railIdempotencyKey],
    );
    expect(ops[0]).toMatchObject({ n: 1 });
    await assertLedgerSums();
  });

  it('a drifting retry payload parks the saga at needs_operator, never a silent proceed', async () => {
    const alice = await party();
    const res = await post('/v1/topups', { fundingSourceId: alice.fsId, amountCents: 5_000, currency: 'USD' }, alice.auth);
    const sagaId = res.json.sagaId as string;
    await run(() => executeStep(sagaId, 'submit_rail', deps)); // attempt 1 records its hash

    // Mutate the step input under the saga's feet.
    await db.pool.query(`UPDATE money_sagas SET amount_cents = 9_999, status = 'reserved', next_attempt_at = now() WHERE id = $1`, [sagaId]);
    await tick();
    expect(await sagaStatus(sagaId)).toBe('needs_operator');
  });

  it('concurrent cash-outs against one wallet cannot overdraw it', async () => {
    const alice = await party({ funded: 10_000 });
    const results = await Promise.all(
      [0, 1, 2].map(() =>
        fetch(`${server.url}/v1/withdrawals`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...alice.auth, ...idempotencyHeader() },
          body: JSON.stringify({ fundingSourceId: alice.fsId, amountCents: 6_000, currency: 'USD' }),
        }),
      ),
    );
    const codes = results.map((r) => r.status).sort();
    expect(codes.filter((c) => c === 202)).toHaveLength(1); // exactly one fits
    expect(codes.filter((c) => c === 422)).toHaveLength(2);
    expect((await balances(alice.walletId)).available).toBe(4_000);
    await assertLedgerSums();
  });
});
