/**
 * §9 tests 34–39 — payout batches over 05's REAL saga machine: 04's drivable rails deliver
 * signed webhooks, runDueSagas advances, syncPayoutStates projects (plan D3).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 90_000 }); // business-day advances cross real webhook round trips
import { resetConfigWith } from '@app/config';
import { useTestDynamoTable, useTestSchema, useTestServer } from '@app/test-support';
import { allowAllRiskGate, ensureChartOfAccounts, getBalance } from '@app/ledger';
import { makeSimControl, type SimControl } from '@app/rails/control';
import { SimulatedBankRail, SimulatedCardRail } from '@app/rails/sim';
import { moneyMovementRoutes, drainWebhookEvents, runDueSagas } from '@app/money-movement';
import { oneShotCharge } from '../src/intents.ts';
import { getMerchant } from '../src/merchants.ts';
import { runBatch, syncPayoutStates } from '../src/payouts.ts';
import { bankFundingSource, merchant, payer, run, type TestMerchant } from './helpers.ts';

const db = useTestSchema();
useTestDynamoTable();

const sim: SimControl = makeSimControl();
const bank = new SimulatedBankRail({ clock: sim.clock });
const card = new SimulatedCardRail({ clock: sim.clock });
const deps = { bank, card };
const server = useTestServer(moneyMovementRoutes({ riskGate: allowAllRiskGate, clock: sim.clock }));

beforeAll(async () => {
  await resetConfigWith({ RAIL_WEBHOOK_BASE_URL: server.url });
});

afterAll(async () => {
  await resetConfigWith({ RAIL_WEBHOOK_BASE_URL: '' });
});

beforeEach(async () => {
  await sim.resetAll();
  // Pin mid-week (04's lesson): T+2 must not silently cross a weekend.
  const now = await sim.clock.now();
  const tuesday = new Date(now);
  tuesday.setUTCHours(16, 0, 0, 0);
  do {
    tuesday.setUTCDate(tuesday.getUTCDate() + 1);
  } while (new Date(`${tuesday.toISOString().slice(0, 10)}T12:00:00Z`).getUTCDay() !== 2);
  await sim.clock.setTo(tuesday);
  await ensureChartOfAccounts(db.pool);
});

async function tick(times = 3): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await run(() => drainWebhookEvents());
    await run(() => runDueSagas(deps, { batchSize: 50 }));
  }
}

/** An active merchant with a linked payout bank source and an accrued balance. */
async function accruedMerchant(accrue: number, opts: Parameters<typeof merchant>[1] = {}): Promise<TestMerchant> {
  const m = await merchant(db, opts);
  const fsId = await bankFundingSource(db, m.ownerUserId);
  await db.pool.query(`UPDATE merchants SET payout_funding_source_id = $2 WHERE id = $1`, [m.id, fsId]);
  if (accrue > 0) {
    const p = await payer(db, { funded: accrue });
    const mm = await getMerchant(m.id);
    await run(() =>
      oneShotCharge(
        { merchant: mm!, payerUserId: p.userId, amountCents: accrue, channel: 'online' },
        { riskGate: allowAllRiskGate },
      ),
    );
  }
  return m;
}

async function payoutRows(merchantId: string) {
  const { rows } = await db.pool.query<{ id: string; state: string; amount_cents: string; failure_code: string | null; saga_id: string }>(
    `SELECT id, state, amount_cents::text AS amount_cents, failure_code, saga_id
       FROM merchant_payouts WHERE merchant_id = $1 ORDER BY created_at`,
    [merchantId],
  );
  return rows;
}

const fsOf = async (merchantId: string): Promise<string> => {
  const { rows } = await db.pool.query<{ payout_funding_source_id: string }>(
    `SELECT payout_funding_source_id FROM merchants WHERE id = $1`,
    [merchantId],
  );
  return rows[0]?.payout_funding_source_id as string;
};

describe('payout batches (§6.7 under D3)', () => {
  it('34+36: runBatch twice for one date → one payout; a live payout blocks the NEXT date too', async () => {
    const m = await accruedMerchant(10_000); // nets 9750
    const today = new Date();
    const first = await run(() => runBatch(today));
    expect(first.initiated).toBe(1);
    const again = await run(() => runBatch(today));
    expect(again.initiated).toBe(0); // same batch_date: idempotent (34)

    const tomorrow = new Date(today.getTime() + 86_400_000);
    const next = await run(() => runBatch(tomorrow));
    expect(next.initiated).toBe(0); // pending payout → skipped (36)

    const rows = await payoutRows(m.id);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]?.amount_cents)).toBe(9_750);
    expect(rows[0]?.saga_id.startsWith('sag_')).toBe(true); // placeholder was swapped

    // The saga holds the funds: nothing spendable while in flight.
    expect(Number((await getBalance(m.payoutAccountId)).availableCents)).toBe(0);
  });

  it('35+39: below-minimum and blocked merchants are skipped, not failed', async () => {
    const small = await accruedMerchant(150, { minPayoutCents: 10_000 }); // nets 147
    const blocked = await accruedMerchant(10_000);
    await db.pool.query(`UPDATE merchants SET payout_blocked_reason = 'refund_shortfall' WHERE id = $1`, [
      blocked.id,
    ]);

    const res = await run(() => runBatch(new Date()));
    expect(res.initiated).toBe(0);
    expect(res.blocked).toBeGreaterThanOrEqual(1); // 39
    expect(await payoutRows(small.id)).toHaveLength(0); // 35: no row, rolls forward
    expect(await payoutRows(blocked.id)).toHaveLength(0);
  });

  it('settles: saga → paid, funds leave merchant_payout, event emitted', async () => {
    const m = await accruedMerchant(10_000);
    await run(() => runBatch(new Date()));
    await tick();
    await sim.clock.advance({ businessDays: 2 }); // ACH settles
    await tick();
    await run(() => syncPayoutStates());

    const rows = await payoutRows(m.id);
    expect(rows[0]?.state).toBe('paid');
    expect(Number((await getBalance(m.payoutAccountId)).availableCents)).toBe(0);
    const { rows: events } = await db.pool.query<{ type: string }>(
      `SELECT type FROM outbox_events WHERE aggregate_id = $1`,
      [rows[0]?.id],
    );
    expect(events.map((e) => e.type)).toContain('merchant.payout.paid');
  });

  it('37: a failed submit releases the hold, leaves the balance; three consecutive failures block', async () => {
    const m = await accruedMerchant(10_000);
    const fsId = await fsOf(m.id);
    for (let i = 0; i < 3; i += 1) {
      // Programs are one-shot (consumed per submission): one per batch attempt.
      await sim.bank.program({ scope: 'fundingSource', id: fsId }, { kind: 'fail', reason: 'invalid_routing' });
    }

    for (let day = 0; day < 3; day += 1) {
      const date = new Date(Date.now() + day * 86_400_000);
      const res = await run(() => runBatch(date));
      expect(res.initiated).toBe(1);
      await tick(6);
      const changed = await run(() => syncPayoutStates());
      expect(changed.changed).toBe(1);
      // Hold released by 05's compensation: the money is spendable again.
      expect(Number((await getBalance(m.payoutAccountId)).availableCents)).toBe(9_750);
    }

    const rows = await payoutRows(m.id);
    expect(rows.map((r) => r.state)).toEqual(['failed', 'failed', 'failed']);
    const { rows: mrow } = await db.pool.query<{ payout_blocked_reason: string }>(
      `SELECT payout_blocked_reason FROM merchants WHERE id = $1`,
      [m.id],
    );
    expect(mrow[0]?.payout_blocked_reason).toBe('repeated_failure'); // 37

    const after = await run(() => runBatch(new Date(Date.now() + 4 * 86_400_000)));
    expect(after.initiated).toBe(0); // 39 again, through the runner
  });

  it('38: an R01 return sets state=returned, restores the balance, and blocks payouts', async () => {
    const m = await accruedMerchant(10_000);
    await sim.bank.program({ scope: 'fundingSource', id: await fsOf(m.id) }, { kind: 'return', code: 'R01' });

    await run(() => runBatch(new Date()));
    await tick();
    await sim.clock.advance({ businessDays: 2 }); // the return webhook lands
    await tick();
    await run(() => syncPayoutStates());

    const rows = await payoutRows(m.id);
    expect(rows[0]?.state).toBe('returned');
    expect(rows[0]?.failure_code).toBe('R01');
    expect(Number((await getBalance(m.payoutAccountId)).availableCents)).toBe(9_750); // restored

    const { rows: mrow } = await db.pool.query<{ payout_blocked_reason: string }>(
      `SELECT payout_blocked_reason FROM merchants WHERE id = $1`,
      [m.id],
    );
    expect(mrow[0]?.payout_blocked_reason).toBe('rail_return:R01');

    const next = await run(() => runBatch(new Date(Date.now() + 86_400_000)));
    expect(next.initiated).toBe(0);
  });

  it('weekly schedule fires only on Mondays; manual never fires', async () => {
    const weekly = await accruedMerchant(10_000, { schedule: 'weekly' });
    const manual = await accruedMerchant(10_000, { schedule: 'manual' });

    const tuesday = new Date('2026-08-04T16:00:00Z'); // a Tuesday
    const res = await run(() => runBatch(tuesday));
    expect(await payoutRows(weekly.id)).toHaveLength(0);
    expect(await payoutRows(manual.id)).toHaveLength(0);
    expect(res.skipped).toBeGreaterThanOrEqual(2);

    const monday = new Date('2026-08-03T16:00:00Z');
    await run(() => runBatch(monday));
    expect(await payoutRows(weekly.id)).toHaveLength(1);
    expect(await payoutRows(manual.id)).toHaveLength(0);
  });
});
