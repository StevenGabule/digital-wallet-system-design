/**
 * §9 — every drivable bank and card outcome against the real stack, the clock's advance
 * contract (including a concurrent second pump), and the settlement files.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from '@app/config';
import { newId, runWithContext, type Money } from '@app/core';
import { withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { SimulatedBankRail } from '../src/sim/bank.ts';
import { SimulatedCardRail } from '../src/sim/card.ts';
import { pumpOnce } from '../src/sim/pump.ts';
import { makeSimControl, type SimControl } from '../src/control.ts';
import { ensureSettlementBucket } from '../src/bootstrap.ts';
import { verifyRailSignature } from '../src/signature.ts';
import { signRailWebhook } from '../src/sim/pump.ts';
import { railId } from '../src/ids.ts';
import {
  RailRejectedError,
  RailTimeoutError,
  type AchRequest,
  type RailOperation,
} from '../src/types.ts';

const db = useTestSchema();

let sim: SimControl;
let bank: SimulatedBankRail;
let card: SimulatedCardRail;

beforeAll(async () => {
  await ensureSettlementBucket();
});

beforeEach(async () => {
  sim = makeSimControl();
  await sim.resetAll();
  // Pin to the next Tuesday noon ET: T+1/T+2 arithmetic must not silently cross a weekend
  // (a Saturday wall-clock start would fire T+2 events during a single businessDays:1 hop).
  const now = await sim.clock.now();
  const tuesday = new Date(now);
  tuesday.setUTCHours(16, 0, 0, 0);
  do {
    tuesday.setUTCDate(tuesday.getUTCDate() + 1);
  } while (new Date(`${tuesday.toISOString().slice(0, 10)}T12:00:00Z`).getUTCDay() !== 2);
  await sim.clock.setTo(tuesday);
  bank = new SimulatedBankRail({ clock: sim.clock });
  card = new SimulatedCardRail({ clock: sim.clock });
});

const run = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

async function seedBankSource(accountType: 'checking' | 'savings' = 'checking'): Promise<{ fsId: string; userId: string }> {
  const fsId = railId('fs');
  const userId = newId('usr');
  await db.pool.query(
    `INSERT INTO funding_sources (id, user_id, kind, provider, provider_token,
       bank_account_type, institution_name, rdfi_routing, last4, status,
       verification_method, verified_at)
     VALUES ($1, $2, 'bank', 'aggregator', $3, $4, 'First Example Bank', '011000015', '6789',
             'active', 'instant', now())`,
    [fsId, userId, `agtok_${fsId.slice(3, 27)}`, accountType],
  );
  return { fsId, userId };
}

async function seedCardSource(): Promise<{ fsId: string; userId: string }> {
  const fsId = railId('fs');
  const userId = newId('usr');
  await db.pool.query(
    `INSERT INTO funding_sources (id, user_id, kind, provider, provider_token, card_brand,
       last4, exp_month, exp_year, status, verification_method, verified_at)
     VALUES ($1, $2, 'card', 'card_processor', $3, 'visa', '4242', 12, 2030, 'active', 'none', now())`,
    [fsId, userId, `cptok_${fsId.slice(3, 27)}`],
  );
  return { fsId, userId };
}

function achReq(fsId: string, userId: string, amountCents = 5_000): AchRequest {
  return {
    railIdempotencyKey: `${newId('ref')}:1`,
    fundingSourceId: fsId,
    userId,
    refId: newId('ref'),
    amount: amountCents as Money,
    secCode: 'WEB',
    descriptor: 'TOPUP',
  };
}

async function opStatus(id: string): Promise<string> {
  const { rows } = await db.pool.query<{ status: string }>(
    `SELECT status FROM rail_operations WHERE id = $1`,
    [id],
  );
  return rows[0]?.status ?? 'missing';
}

describe('bank rail outcomes', () => {
  it('settles at T+1 and appears settled in that day’s ach_settlement', async () => {
    const { fsId, userId } = await seedBankSource();
    const op = await run(() => withTransaction((tx) => bank.debit(tx, achReq(fsId, userId))));
    expect(op.status).toBe('submitted');
    expect(op.expectedSettlementDate).toBeTruthy();

    await sim.clock.advance({ businessDays: 1 });
    expect(await opStatus(op.id)).toBe('settled'); // no polling: advance's contract

    const file = await bank.generateSettlementReport(op.expectedSettlementDate as string);
    const body = await (
      await s3().send(new GetObjectCommand({ Bucket: file.bucket, Key: file.key }))
    ).Body?.transformToString();
    const row = body?.split('\n').find((l) => l.includes(op.id));
    expect(row, body).toContain('settled');
  });

  it('settle_late shows open on T+1 and settled on T+2; expected date stays T+1', async () => {
    const { fsId, userId } = await seedBankSource();
    await sim.bank.program({ scope: 'fundingSource', id: fsId }, { kind: 'settle_late' });
    const op = await run(() => withTransaction((tx) => bank.debit(tx, achReq(fsId, userId))));
    const expected = op.expectedSettlementDate as string;

    await sim.clock.advance({ businessDays: 1 });
    const t1 = await bank.generateSettlementReport(expected);
    const t1Body = await (
      await s3().send(new GetObjectCommand({ Bucket: t1.bucket, Key: t1.key }))
    ).Body?.transformToString();
    expect(t1Body?.split('\n').find((l) => l.includes(op.id))).toContain('open');

    await sim.clock.advance({ businessDays: 1 });
    expect(await opStatus(op.id)).toBe('settled');
    const t2date = await sim.clock.businessDate();
    const t2 = await bank.generateSettlementReport(t2date);
    const t2Body = await (
      await s3().send(new GetObjectCommand({ Bucket: t2.bucket, Key: t2.key }))
    ).Body?.transformToString();
    expect(t2Body?.split('\n').find((l) => l.includes(op.id))).toContain('settled');
    const { rows } = await db.pool.query(
      `SELECT expected_settlement_date::text AS d FROM rail_operations WHERE id = $1`,
      [op.id],
    );
    expect(rows[0]).toMatchObject({ d: expected }); // never rewritten
  });

  it('fail throws RailRejectedError and persists the op as failed', async () => {
    const { fsId, userId } = await seedBankSource();
    await sim.bank.program({ scope: 'fundingSource', id: fsId }, { kind: 'fail', reason: 'invalid_routing' });
    let thrown: unknown;
    await run(() =>
      withTransaction(async (tx) => {
        try {
          await bank.debit(tx, achReq(fsId, userId));
        } catch (e) {
          thrown = e; // caller keeps its transaction alive and commits the failure record
        }
      }),
    );
    expect(thrown).toBeInstanceOf(RailRejectedError);
    const { rows } = await db.pool.query(
      `SELECT status FROM rail_operations WHERE funding_source_id = $1`,
      [fsId],
    );
    expect(rows[0]).toMatchObject({ status: 'failed' });
  });

  it('timeout throws RailTimeoutError carrying the railOpId; the row is submitted_unknown', async () => {
    const { fsId, userId } = await seedBankSource();
    await sim.bank.program({ scope: 'fundingSource', id: fsId }, { kind: 'timeout' });
    let thrown: RailTimeoutError | undefined;
    await run(() =>
      withTransaction(async (tx) => {
        try {
          await bank.debit(tx, achReq(fsId, userId));
        } catch (e) {
          thrown = e as RailTimeoutError;
        }
      }),
    );
    expect(thrown).toBeInstanceOf(RailTimeoutError);
    expect(await opStatus(thrown?.railOpId ?? '')).toBe('submitted_unknown');
  });

  it.each([
    ['R01', 'active', true],
    ['R02', 'suspended', false],
    ['R03', 'suspended', false],
  ] as const)('return %s leaves the source %s (retryable=%s)', async (code, fsStatus, retryable) => {
    const { fsId, userId } = await seedBankSource();
    await sim.bank.program({ scope: 'fundingSource', id: fsId }, { kind: 'return', code });
    const op = await run(() => withTransaction((tx) => bank.debit(tx, achReq(fsId, userId))));
    await sim.clock.advance({ businessDays: 2 });
    expect(await opStatus(op.id)).toBe('returned');
    const { rows } = await db.pool.query(
      `SELECT status FROM funding_sources WHERE id = $1`,
      [fsId],
    );
    expect(rows[0]).toMatchObject({ status: fsStatus });
    const { rows: events } = await db.pool.query<{ payload: { retryable: boolean } }>(
      `SELECT payload FROM outbox_events WHERE type = 'rail.operation.returned' AND aggregate_id = $1`,
      [op.id],
    );
    expect(events[0]?.payload).toMatchObject({ returnCode: code, retryable });
  });

  it('R10 forced 45 days AFTER settling flips settled → returned and lands in that day’s nacha file', async () => {
    const { fsId, userId } = await seedBankSource();
    const op = await run(() => withTransaction((tx) => bank.debit(tx, achReq(fsId, userId))));
    await sim.clock.advance({ businessDays: 1 });
    expect(await opStatus(op.id)).toBe('settled');

    await sim.bank.forceReturn(op.id, 'R10', { days: 45 });
    await sim.clock.advance({ days: 45 });
    expect(await opStatus(op.id)).toBe('returned');

    const day45 = await sim.clock.businessDate();
    const file = await bank.generateReturnFile(day45);
    expect(file.recordCount).toBe(1);
    const body = await (
      await s3().send(new GetObjectCommand({ Bucket: file.bucket, Key: file.key }))
    ).Body?.transformToString();
    const lines = (body ?? '').split('\n').filter((l) => l.length > 0);
    // 94 chars per line, blocked to a multiple of ten.
    for (const line of lines) expect(line).toHaveLength(94);
    expect(lines.length % 10).toBe(0);
    // Addenda 99 carries the return reason at positions 4-6 and the original trace at 7-21.
    const addenda = lines.find((l) => l.startsWith('799'));
    expect(addenda?.slice(3, 6)).toBe('R10');
    expect(addenda?.slice(6, 21)).toBe(op.traceNumber);
    // The DFI account field (13-29) is masked to 13 stars + last4.
    const entry = lines.find((l) => l.startsWith('6'));
    expect(entry?.slice(12, 29)).toBe('*'.repeat(13) + '6789');
  });

  it('a retried debit with the same railIdempotencyKey yields ONE operation', async () => {
    const { fsId, userId } = await seedBankSource();
    const req = achReq(fsId, userId);
    const first = await run(() => withTransaction((tx) => bank.debit(tx, req)));
    const second = await run(() => withTransaction((tx) => bank.debit(tx, req)));
    expect(second.id).toBe(first.id);
    expect(second.traceNumber).toBe(first.traceNumber);
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM rail_operations WHERE funding_source_id = $1`,
      [fsId],
    );
    expect(rows[0]).toMatchObject({ n: 1 });
  });

  it('credit issues transaction code 22 for checking and 32 for savings; cancel is two-branched', async () => {
    const checking = await seedBankSource('checking');
    const savings = await seedBankSource('savings');
    const op22 = await run(() =>
      withTransaction((tx) => bank.credit(tx, achReq(checking.fsId, checking.userId))),
    );
    const op32 = await run(() =>
      withTransaction((tx) => bank.credit(tx, achReq(savings.fsId, savings.userId))),
    );
    const { rows } = await db.pool.query<{ id: string; transaction_code: string }>(
      `SELECT id, transaction_code FROM rail_operations WHERE id = ANY($1) ORDER BY id`,
      [[op22.id, op32.id].sort()],
    );
    const byId = new Map(rows.map((r) => [r.id, r.transaction_code]));
    expect(byId.get(op22.id)).toBe('22');
    expect(byId.get(op32.id)).toBe('32');

    // cancel before cutoff → canceled; after settlement → false.
    expect(await run(() => withTransaction((tx) => bank.cancel(tx, op22.id)))).toBe(true);
    expect(await opStatus(op22.id)).toBe('canceled');
    await sim.clock.advance({ businessDays: 1 });
    expect(await opStatus(op32.id)).toBe('settled');
    expect(await run(() => withTransaction((tx) => bank.cancel(tx, op32.id)))).toBe(false);
  });
});

describe('card rail outcomes', () => {
  async function authorized(): Promise<{ op: RailOperation; fsId: string; userId: string }> {
    const { fsId, userId } = await seedCardSource();
    const op = await run(() =>
      withTransaction((tx) =>
        card.authorize(tx, {
          railIdempotencyKey: `${newId('ref')}:auth`,
          fundingSourceId: fsId,
          userId,
          refId: newId('ref'),
          amount: 7_500 as Money,
          descriptor: 'TOPUP',
        }),
      ),
    );
    return { op, fsId, userId };
  }

  it('authorize approves with an auth code; decline throws and persists declined', async () => {
    const { op } = await authorized();
    expect(op.status).toBe('authorized');
    const { rows } = await db.pool.query(
      `SELECT auth_code FROM rail_operations WHERE id = $1`,
      [op.id],
    );
    expect((rows[0] as { auth_code: string }).auth_code).toMatch(/^A\d{6}$/);

    const { fsId, userId } = await seedCardSource();
    await sim.card.program(
      { scope: 'fundingSource', id: fsId },
      { authorize: { outcome: 'decline', code: 'do_not_honor' } },
    );
    let thrown: RailRejectedError | undefined;
    await run(() =>
      withTransaction(async (tx) => {
        try {
          await card.authorize(tx, {
            railIdempotencyKey: `${newId('ref')}:auth`,
            fundingSourceId: fsId,
            userId,
            refId: newId('ref'),
            amount: 100 as Money,
            descriptor: 'X',
          });
        } catch (e) {
          thrown = e as RailRejectedError;
        }
      }),
    );
    expect(thrown?.code).toBe('do_not_honor');
    const { rows: declined } = await db.pool.query(
      `SELECT status FROM rail_operations WHERE funding_source_id = $1`,
      [fsId],
    );
    expect(declined[0]).toMatchObject({ status: 'declined' });
  });

  it('capture → settled at T+1 as a sale row; fees reduce net settlement', async () => {
    await sim.card.setFeeSchedule({ interchangeBps: 150, networkFeeCents: 30 });
    const { op } = await authorized();
    await run(() =>
      withTransaction((tx) =>
        card.capture(tx, { railIdempotencyKey: `${op.id}:cap`, railOpId: op.id, amount: 7_500 as Money }),
      ),
    );
    expect(await opStatus(op.id)).toBe('captured');
    await sim.clock.advance({ businessDays: 1 });
    expect(await opStatus(op.id)).toBe('settled');

    const date = await sim.clock.businessDate();
    const file = await card.generateSettlementReport(date);
    const body = await (
      await s3().send(new GetObjectCommand({ Bucket: file.bucket, Key: file.key }))
    ).Body?.transformToString();
    const row = body?.split('\n').find((l) => l.includes(op.id));
    expect(row).toContain('sale');
    // net = 7500 - round(7500*150/10000)=113 - 30 = 7357
    expect(row).toContain('7357');
    const trailer = body?.split('\n').filter((l) => l.startsWith('T,'))[0];
    expect(trailer).toBe('T,1,7500,0,0,143,7357');
  });

  it('chargeback lands 60 days later and emits rail.card.chargeback_received', async () => {
    const { op } = await authorized();
    await run(() =>
      withTransaction((tx) =>
        card.capture(tx, { railIdempotencyKey: `${op.id}:cap`, railOpId: op.id, amount: 7_500 as Money }),
      ),
    );
    await sim.clock.advance({ businessDays: 1 });
    await sim.card.chargeback(op.id, { reasonCode: '10.4', at: { days: 60 } });
    await sim.clock.advance({ days: 60 });
    expect(await opStatus(op.id)).toBe('charged_back');

    const { rows } = await db.pool.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM outbox_events WHERE type = 'rail.card.chargeback_received' AND aggregate_id = $1`,
      [op.id],
    );
    expect(rows[0]?.payload).toMatchObject({ reasonCode: '10.4', amountCents: 7500 });

    const date = await sim.clock.businessDate();
    const file = await card.generateSettlementReport(date);
    const body = await (
      await s3().send(new GetObjectCommand({ Bucket: file.bucket, Key: file.key }))
    ).Body?.transformToString();
    expect(body?.split('\n').find((l) => l.includes(op.id))).toContain('chargeback');
  });

  it('voidAuthorization before capture cancels settlement; refund settles independently', async () => {
    const { op } = await authorized();
    await run(() => withTransaction((tx) => card.voidAuthorization(tx, op.id)));
    await sim.clock.advance({ businessDays: 2 });
    expect(await opStatus(op.id)).toBe('voided'); // no settle event survived

    const second = await authorized();
    await run(() =>
      withTransaction((tx) =>
        card.capture(tx, { railIdempotencyKey: `${second.op.id}:cap`, railOpId: second.op.id, amount: 7_500 as Money }),
      ),
    );
    await sim.clock.advance({ businessDays: 1 });
    const refund = await run(() =>
      withTransaction((tx) =>
        card.refund(tx, {
          railIdempotencyKey: `${second.op.id}:refund`,
          railOpId: second.op.id,
          amount: 2_000 as Money,
          refId: newId('ref'),
        }),
      ),
    );
    expect(refund.kind).toBe('card_refund');
    await sim.clock.advance({ businessDays: 1 });
    expect(await opStatus(refund.id)).toBe('settled');
  });
});

describe('the clock and the files', () => {
  it('advance resolves only after due events fired — with a CONCURRENT second pump racing it', async () => {
    const { fsId, userId } = await seedBankSource();
    const op = await run(() => withTransaction((tx) => bank.debit(tx, achReq(fsId, userId))));
    // A second pump loop in the background: SKIP LOCKED coordination, plan §1.
    const rival = setInterval(() => {
      void pumpOnce(sim.clock).catch(() => undefined);
    }, 10);
    try {
      await sim.clock.advance({ businessDays: 1 });
      expect(await opStatus(op.id)).toBe('settled'); // first read, no polling
    } finally {
      clearInterval(rival);
    }
  });

  it('advance rejects non-positive durations; setTo rejects the past; businessDays skip weekends', async () => {
    await expect(sim.clock.advance({ ms: -5 })).rejects.toThrow(/never runs backwards|positive/);
    const now = await sim.clock.now();
    await expect(sim.clock.setTo(new Date(now.getTime() - 1000))).rejects.toThrow(/past/);

    // Pin to a Friday noon ET, then +1 business day must be Monday.
    //
    // COMPUTED, never hard-coded. The original literal ('2026-08-07T16:00:00Z') was in the
    // future when this test was written and became THE PAST on 2026-08-07 — from that
    // afternoon on, setTo correctly rejected it and the test was deterministically red. A
    // pinned future date is a bomb with a fuse exactly as long as the calendar; derive the
    // next Friday 16:00Z (noon ET) strictly after the simulated clock instead.
    const base = await sim.clock.now();
    const friday = new Date(base);
    friday.setUTCHours(16, 0, 0, 0);
    while (friday.getUTCDay() !== 5 || friday.getTime() <= base.getTime()) {
      friday.setUTCDate(friday.getUTCDate() + 1);
    }
    await sim.clock.setTo(friday);
    await sim.clock.advance({ businessDays: 1 });
    const date = await sim.clock.businessDate();
    expect(new Date(`${date}T12:00:00Z`).getUTCDay()).toBe(1); // Monday
  });

  it('regeneration: unchanged data returns the same sha; new activity writes sequence 2', async () => {
    const { fsId, userId } = await seedBankSource();
    await sim.bank.program({ scope: 'fundingSource', id: fsId }, { kind: 'return', code: 'R01' });
    const op = await run(() => withTransaction((tx) => bank.debit(tx, achReq(fsId, userId))));
    await sim.clock.advance({ businessDays: 2 });
    const date = await sim.clock.businessDate();

    const first = await bank.generateReturnFile(date);
    const again = await bank.generateReturnFile(date);
    expect(again.sequence).toBe(first.sequence);
    expect(again.sha256).toBe(first.sha256);

    // New activity on the same date → sequence 2, sealed file untouched.
    await sim.bank.forceReturn(op.id, 'R10'); // immediate second return event (same op, new day? same date)
    await pumpOnce(sim.clock);
    const second = await bank.generateReturnFile(date);
    expect(second.sequence).toBe(first.sequence + 1);
    expect(second.sha256).not.toBe(first.sha256);
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM settlement_files WHERE file_type = 'nacha_return' AND business_date = $1`,
      [date],
    );
    expect(rows[0]).toMatchObject({ n: 2 });
  });

  it('simulator signatures verify under verifyRailSignature after a 60-day advance; stale and tampered fail', async () => {
    await sim.clock.advance({ days: 60 });
    const at = Math.floor((await sim.clock.now()).getTime() / 1000);
    const body = Buffer.from(JSON.stringify({ eventId: 'evt_x', eventType: 'ach.settled' }));
    const header = signRailWebhook(body.toString(), at, 'test-secret');

    expect(await verifyRailSignature(body, header, 'test-secret', sim.clock)).toEqual({ ok: true });
    expect(await verifyRailSignature(Buffer.from('{"tampered":1}'), header, 'test-secret', sim.clock)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
    const stale = signRailWebhook(body.toString(), at - 301, 'test-secret');
    expect(await verifyRailSignature(body, stale, 'test-secret', sim.clock)).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(await verifyRailSignature(body, 'garbage', 'test-secret', sim.clock)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
});
