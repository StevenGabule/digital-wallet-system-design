/**
 * DoD 7 — recordExpectation is called by 05 at the right point, over 05's REAL saga
 * machinery: sim rails, real signed webhooks, real settlement files, then 11's ingest.
 * Also proves plan D2's commute (webhook-settle first → file ingest posts nothing) and
 * §6.3's silent close for a return 05 already handled.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 90_000 });
import { resetConfigWith } from '@app/config';
import { newId, runWithContext } from '@app/core';
import {
  authHeader, idempotencyHeader, useTestDynamoTable, useTestSchema, useTestServer,
} from '@app/test-support';
import { allowAllRiskGate, ensureChartOfAccounts, wholeLedgerSum } from '@app/ledger';
import { makeSimControl, type SimControl } from '@app/rails/control';
import { SimulatedBankRail, SimulatedCardRail } from '@app/rails/sim';
import {
  ensureSettlementBucket, generateBankReturnFile, generateBankSettlementReport, toBusinessDate,
} from '@app/rails';
import { railId } from '../../rails/src/ids.ts';
import { moneyMovementRoutes } from '../../money-movement/src/routes.ts';
import { drainWebhookEvents, runDueSagas } from '../../money-movement/src/worker.ts';
import { loadSaga } from '../../money-movement/src/repo.ts';
import { ingestSettlementFile } from '../src/ingest.ts';
import { sweepStalePending } from '../src/nightly.ts';

const db = useTestSchema();
useTestDynamoTable();

const sim: SimControl = makeSimControl();
const bank = new SimulatedBankRail({ clock: sim.clock });
const card = new SimulatedCardRail({ clock: sim.clock });
const deps = { bank, card };
const server = useTestServer(moneyMovementRoutes({ riskGate: allowAllRiskGate, clock: sim.clock }));

beforeAll(async () => {
  await resetConfigWith({ RAIL_WEBHOOK_BASE_URL: server.url });
  await ensureSettlementBucket();
});

afterAll(async () => {
  await resetConfigWith({ RAIL_WEBHOOK_BASE_URL: '' });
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
});

const run = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

async function tick(times = 3): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await drainWebhookEvents();
    await runDueSagas(deps, { batchSize: 50 });
  }
}

async function party(): Promise<{ userId: string; walletId: string; fsId: string; auth: Record<string, string> }> {
  const userId = newId('usr');
  await db.pool.query(
    `INSERT INTO kyc_profiles (subject_id, subject_type, status, decided_at, screened_list_version)
     VALUES ($1, 'user', 'approved', now(), 'v-test')`,
    [userId]);
  const walletId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [walletId, userId]);
  const fsId = railId('fs');
  await db.pool.query(
    `INSERT INTO funding_sources (id, user_id, kind, provider, provider_token,
       bank_account_type, institution_name, rdfi_routing, last4, status, verification_method, verified_at)
     VALUES ($1, $2, 'bank', 'aggregator', $3, 'checking', 'First Example Bank', '011000015',
             '6789', 'active', 'instant', now())`,
    [fsId, userId, `agtok_${fsId.slice(3, 27)}`]);
  return { userId, walletId, fsId, auth: authHeader({ userId, scopes: ['wallet:read', 'wallet:write'] }) };
}

async function post(path: string, body: unknown, auth: Record<string, string>) {
  const res = await fetch(`${server.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth, ...idempotencyHeader() },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe('05 wiring, the commute, and the silent return', () => {
  it('a real top-up births an expectation WITH the rail trace; the file then explains it with zero postings', async () => {
    const alice = await party();
    const res = await post('/v1/topups', { fundingSourceId: alice.fsId, amountCents: 5_000, currency: 'USD' }, alice.auth);
    expect(res.status, JSON.stringify(res.json)).toBe(202);
    const sagaId = res.json.sagaId as string;
    await tick();

    // DoD 7: the expectation was born in post_pending's transaction, P1-keyed.
    const saga = await loadSaga(sagaId);
    const { rows: exps } = await db.pool.query<{
      id: string; rail: string; direction: string; amount_cents: string;
      rail_reference: string | null; state: string; counterparty_ref: string | null;
    }>(
      `SELECT id, rail, direction, amount_cents::text AS amount_cents, rail_reference, state, counterparty_ref
         FROM settlement_expectations WHERE ref_id = $1`, [saga?.refId]);
    expect(exps).toHaveLength(1);
    const { rows: op } = await db.pool.query<{ trace_number: string }>(
      `SELECT trace_number FROM rail_operations WHERE id = $1`, [saga?.railReference]);
    expect(exps[0]).toMatchObject({
      rail: 'bank_ach', direction: 'inbound', state: 'open',
      rail_reference: op[0]?.trace_number, counterparty_ref: alice.fsId,
    });
    expect(Number(exps[0]?.amount_cents)).toBe(5_000);

    // The webhook settles first (the normal night). Then the file arrives.
    await sim.clock.advance({ businessDays: 1 });
    await tick();
    expect((await loadSaga(sagaId))?.status).toBe('settled');

    const businessDate = toBusinessDate(await sim.clock.now());
    const file = await run(() => generateBankSettlementReport(businessDate, sim.clock));
    const result = await run(() =>
      ingestSettlementFile({ rail: 'bank_ach', s3Bucket: file.bucket, s3Key: file.key, trigger: 'schedule' }));

    // Plan D2's commute: the match is recorded, the settle posting is a recorded no-op.
    expect(result.outcome).toBe('completed');
    expect(result.recordsMatched).toBe(1);
    expect(result.postingsMade).toBe(0);
    expect(result.breaksOpened).toBe(0);
    const { rows: closed } = await db.pool.query<{ state: string }>(
      `SELECT state FROM settlement_expectations WHERE id = $1`, [exps[0]?.id]);
    expect(closed[0]?.state).toBe('settled');
    const { rows: rec } = await db.pool.query<{ matched_pass: string }>(
      `SELECT matched_pass FROM recon_records WHERE rail_reference = $1`, [op[0]?.trace_number]);
    expect(rec[0]?.matched_pass).toBe('P1');
    expect(await wholeLedgerSum()).toBe(0n);
  });

  it('a return 05 already handled closes silently: no break, no posting, expectation returned', async () => {
    const bob = await party();
    await sim.bank.program({ scope: 'fundingSource', id: bob.fsId }, { kind: 'return', code: 'R01' });
    const res = await post('/v1/topups', { fundingSourceId: bob.fsId, amountCents: 3_000, currency: 'USD' }, bob.auth);
    const sagaId = res.json.sagaId as string;
    await tick();
    await sim.clock.advance({ businessDays: 2 });
    await tick();
    expect((await loadSaga(sagaId))?.status).toBe('returned');

    const businessDate = toBusinessDate(await sim.clock.now());
    const returnFile = await run(() => generateBankReturnFile(businessDate, sim.clock));
    expect(returnFile.recordCount).toBe(1);
    const result = await run(() =>
      ingestSettlementFile({ rail: 'bank_ach', s3Bucket: returnFile.bucket, s3Key: returnFile.key, trigger: 'schedule' }));
    expect(result.recordsParsed).toBe(1);
    expect(result.breaksOpened).toBe(0);
    expect(result.postingsMade).toBe(0);

    const { rows: rec } = await db.pool.query<{ match_state: string }>(
      `SELECT match_state FROM recon_records WHERE record_type = 'return'`);
    expect(rec[0]?.match_state).toBe('superseded');

    // The sweeper closes the explained expectation instead of breaking it.
    const saga = await loadSaga(sagaId);
    await run(() => sweepStalePending({ asOf: new Date(Date.now() + 30 * 86_400_000) }));
    const { rows: exp } = await db.pool.query<{ state: string }>(
      `SELECT state FROM settlement_expectations WHERE ref_id = $1`, [saga?.refId]);
    expect(exp[0]?.state).toBe('returned');
    const { rows: breaks } = await db.pool.query(`SELECT 1 FROM recon_breaks`);
    expect(breaks).toHaveLength(0);
    expect(await wholeLedgerSum()).toBe(0n);
  });
});
