/**
 * Split 15 §6 — the card_issuing rail end to end: real card spend through 14, the network's report
 * through 11's pipeline, real Postgres and S3. Every test also checks the load-bearing claim (§1):
 * the cash a report posts to payout_clearing equals its declared net, whatever its lines matched.
 */
import { createHmac } from 'node:crypto';
import { renderIssuerSettlementReport, simulatedInterchange } from '@app/cards';
import { getConfig } from '@app/config';
import { ensureChartOfAccounts } from '@app/ledger';
import { ensureSettlementBucket } from '@app/rails';
import { useTestSchema } from '@app/test-support';
import { newId } from '@app/core';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { approveResolution, resolveBreak } from '../src/breaks.ts';
import { signIssuerReport, sweepUnsettledCardTransactions } from '../src/issuing.ts';
import { runNightlyIngest } from '../src/nightly.ts';
import {
  balance, balances, breaksFor, cashPostedBy, declaredNet, dropReport, forceCapture, ingestReport, lineFor,
  purchase, refund, spender, strangerLine, uniqueBusinessDate, CARD_SETTLEMENT,
} from './card-helpers.ts';
import { pendingTopup, run } from './helpers.ts';

vi.setConfig({ testTimeout: 90_000 });

const db = useTestSchema();

beforeAll(async () => {
  await ensureSettlementBucket();
});

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

const count = async (sql: string, params: unknown[] = []): Promise<number> => {
  const { rows } = await db.pool.query<{ n: string }>(sql, params);
  return Number(rows[0]?.n ?? 0);
};
const ic = simulatedInterchange;

describe('issuer settlement (§6.2–§6.3)', () => {
  it('an exact report settles every line: card_settlement paid down, interchange earned, the declared net paid out', async () => {
    const s = await spender(db);
    const p1 = await purchase(db, s, 2_500);
    const p2 = await forceCapture(db, s, 1_200);
    const r = await refund(db, s, 700);
    expect(await balance(db, CARD_SETTLEMENT)).toBe(3_000); // what 14 left owing
    const before = await balances(db);

    const lines = [lineFor(p1), lineFor(p2), lineFor(r)];
    const res = await ingestReport(lines);
    expect(res).toMatchObject({ outcome: 'completed', recordsParsed: 3, recordsMatched: 3, breaksOpened: 0, postingsMade: 3 });

    const after = await balances(db);
    expect(after.settlement).toBe(0); // owed exactly what was cleared, paid exactly that
    expect(after.interchange - before.interchange).toBe(ic(2_500) + ic(1_200) - ic(700));
    expect(after.payout - before.payout).toBe(declaredNet(lines));
    expect(after.suspense - before.suspense).toBe(0);
    expect(await cashPostedBy(db, res.fileId)).toBe(declaredNet(lines));

    const { rows: matches } = await db.pool.query<{ card_txn_id: string; network_amount_cents: string; interchange_cents: string }>(
      `SELECT m.card_txn_id, m.network_amount_cents::text AS network_amount_cents, m.interchange_cents::text AS interchange_cents
         FROM card_settlement_matches m ORDER BY m.network_amount_cents DESC`,
    );
    expect(matches).toEqual([
      { card_txn_id: p1.cardTxnId, network_amount_cents: '2500', interchange_cents: String(ic(2_500)) },
      { card_txn_id: p2.cardTxnId, network_amount_cents: '1200', interchange_cents: String(ic(1_200)) },
      { card_txn_id: r.cardTxnId, network_amount_cents: '700', interchange_cents: String(ic(700)) },
    ]);
    expect(await count(`SELECT count(*)::text AS n FROM recon_records WHERE match_state = 'matched' AND matched_pass = 'P1'`)).toBe(3);
    expect(await count(`SELECT count(*)::text AS n FROM outbox_events WHERE type = 'recon.settlement.posted'`)).toBe(3);
  });

  it('a line for a movement 14 never posted is unmatched_in_file, its net parked in suspense', async () => {
    const s = await spender(db);
    const p = await purchase(db, s, 4_000);
    const stranger = strangerLine(900);
    const before = await balances(db);
    const lines = [lineFor(p), stranger];
    const res = await ingestReport(lines);
    expect(res).toMatchObject({ recordsMatched: 1, breaksOpened: 1, postingsMade: 2 });

    const [b] = await breaksFor(db, res.fileId);
    expect(b).toMatchObject({ classification: 'unmatched_in_file', amount: 900, delta: null, cardTxnId: null, state: 'open' });
    expect(b?.suspenseRefId).toMatch(/^rcn_[0-9a-f]{24}$/);
    const after = await balances(db);
    expect(after.suspense - before.suspense).toBe(-(900 - ic(900))); // cash left; suspense holds the receivable
    expect(after.payout - before.payout).toBe(declaredNet(lines));
    expect(await count(`SELECT count(*)::text AS n FROM outbox_events WHERE type = 'recon.break.opened'`)).toBe(1);
  });

  it('kind is part of the match: a refund line naming a purchase is unmatched_in_file, cash in', async () => {
    const s = await spender(db);
    const p = await purchase(db, s, 3_000);
    const before = await balances(db);
    const lines = [lineFor(p, { type: 'refund' })];
    const res = await ingestReport(lines);
    expect(res).toMatchObject({ recordsMatched: 0, breaksOpened: 1 });
    expect((await breaksFor(db, res.fileId))[0]?.classification).toBe('unmatched_in_file');
    const after = await balances(db);
    expect(after.suspense - before.suspense).toBe(3_000 - ic(3_000)); // money came back unexplained
    expect(after.payout - before.payout).toBe(declaredNet(lines));
    expect(after.settlement).toBe(before.settlement); // the purchase is still owed
    expect(await count(`SELECT count(*)::text AS n FROM card_settlement_matches`)).toBe(0);
  });

  it('a movement settles once: a second line for it, in a later report, is unmatched_in_file', async () => {
    const s = await spender(db);
    const p = await purchase(db, s, 2_000);
    await ingestReport([lineFor(p)]);
    const mid = await balances(db);
    const lines = [lineFor(p, { clearedAt: '2026-12-07T09:00:00Z' })];
    const second = await ingestReport(lines, { businessDate: '2026-12-07' });
    expect(second).toMatchObject({ recordsMatched: 0, breaksOpened: 1 });
    expect((await breaksFor(db, second.fileId))[0]?.classification).toBe('unmatched_in_file');
    const after = await balances(db);
    expect(after.settlement).toBe(mid.settlement); // paid down once, not twice
    expect(after.payout - mid.payout).toBe(declaredNet(lines));
    expect(await count(`SELECT count(*)::text AS n FROM card_settlement_matches WHERE card_txn_id = $1`, [p.cardTxnId])).toBe(1);
  });

  it.each([
    ['takes more', 2_100, 100],
    ['takes less', 1_900, -100],
  ])('when the network %s than the ledger: settle the ledger amount, park the delta, pay the declared net', async (_n, networkAmount, delta) => {
    const s = await spender(db);
    const p = await purchase(db, s, 2_000);
    const before = await balances(db);
    const lines = [lineFor(p, { amountCents: networkAmount })];
    const res = await ingestReport(lines);
    expect(res).toMatchObject({ recordsMatched: 0, breaksOpened: 1, postingsMade: 2 });
    expect((await breaksFor(db, res.fileId))[0]).toMatchObject({
      classification: 'amount_mismatch', amount: networkAmount, delta, cardTxnId: p.cardTxnId,
    });
    const after = await balances(db);
    expect(after.settlement - before.settlement).toBe(-2_000); // the LEDGER amount, never the network's
    expect(after.interchange - before.interchange).toBe(ic(networkAmount));
    expect(after.suspense - before.suspense).toBe(-delta);
    expect(after.payout - before.payout).toBe(declaredNet(lines));
    expect(await count(`SELECT count(*)::text AS n FROM card_settlement_matches WHERE card_txn_id = $1`, [p.cardTxnId])).toBe(1);
  });

  it('a refund the network reports larger than the ledger: the delta is cash that came back unexplained', async () => {
    const s = await spender(db);
    const r = await refund(db, s, 1_000);
    const before = await balances(db);
    const lines = [lineFor(r, { amountCents: 1_100 })];
    const res = await ingestReport(lines);
    expect((await breaksFor(db, res.fileId))[0]).toMatchObject({ classification: 'amount_mismatch', delta: 100 });
    const after = await balances(db);
    expect(after.settlement - before.settlement).toBe(1_000);
    expect(after.suspense - before.suspense).toBe(100);
    expect(after.payout - before.payout).toBe(declaredNet(lines)); // negative: cash in
  });

  it('a ledger amount at or under the interchange settles nothing: the whole net waits in suspense', async () => {
    const s = await spender(db);
    const p = await purchase(db, s, 50);
    const before = await balances(db);
    const lines = [lineFor(p, { amountCents: 5_000, interchangeCents: 75 })];
    const res = await ingestReport(lines);
    expect((await breaksFor(db, res.fileId))[0]).toMatchObject({ classification: 'unmatched_in_file', cardTxnId: null });
    const after = await balances(db);
    expect(after.settlement).toBe(before.settlement);
    expect(after.suspense - before.suspense).toBe(-(5_000 - 75));
    expect(after.payout - before.payout).toBe(declaredNet(lines));
  });
});

describe('idempotence and crash-resume (§6.6)', () => {
  it('the same report delivered twice: the second run is a no_op with zero postings', async () => {
    const s = await spender(db);
    const lines = [lineFor(await purchase(db, s, 1_500)), strangerLine(300)];
    const first = await ingestReport(lines);
    const entries = await count(`SELECT count(*)::text AS n FROM ledger_entries`);
    const again = await ingestReport(lines); // same bytes, new S3 key
    expect(again).toMatchObject({ fileId: first.fileId, outcome: 'no_op', postingsMade: 0 });
    expect(await count(`SELECT count(*)::text AS n FROM ledger_entries`)).toBe(entries);
    expect(await count(`SELECT count(*)::text AS n FROM recon_breaks`)).toBe(1);
  });

  it('an amended report that repeats lines settles only its new ones', async () => {
    const s = await spender(db);
    const a = await purchase(db, s, 1_000);
    const b = await purchase(db, s, 2_000);
    await ingestReport([lineFor(a)]);
    const mid = await balances(db);
    const amended = await ingestReport([lineFor(a), lineFor(b)]);
    expect(amended).toMatchObject({ outcome: 'completed', recordsParsed: 2, recordsMatched: 1, postingsMade: 1, breaksOpened: 0 });
    const after = await balances(db);
    expect(after.payout - mid.payout).toBe(declaredNet([lineFor(b)]));
    expect(await cashPostedBy(db, amended.fileId)).toBe(declaredNet([lineFor(b)]));
    expect(await count(`SELECT count(*)::text AS n FROM card_settlement_matches`)).toBe(2);
  });

  it('a crash mid-report resumes to the totals of one clean run, with no line half-applied', async () => {
    const s = await spender(db);
    const lines = [
      lineFor(await purchase(db, s, 1_000)),
      strangerLine(400),
      lineFor(await purchase(db, s, 3_000), { amountCents: 3_050 }),
      lineFor(await refund(db, s, 500)),
    ];
    const before = await balances(db);
    const boom = new Error('injected crash');
    const crashed = ingestReport(lines, { faults: { afterApplyUnit: (n) => { if (n === 2) throw boom; } } });
    await expect(crashed).rejects.toThrow('injected crash');
    // Two whole lines landed; the other two have no effect at all.
    expect(await count(`SELECT count(*)::text AS n FROM recon_records WHERE match_state = 'unmatched'`)).toBe(2);

    await db.pool.query(`UPDATE recon_file_runs SET started_at = started_at - interval '10 minutes' WHERE finished_at IS NULL`);
    expect(await count(`SELECT count(*)::text AS n FROM recon_files`)).toBe(1);
    const resumed = await ingestReport(lines); // same bytes → same file → resume
    expect(resumed.outcome).toBe('completed');

    const after = await balances(db);
    expect(after.payout - before.payout).toBe(declaredNet(lines));
    expect(after.settlement - before.settlement).toBe(-(1_000 + 3_000 - 500));
    expect(after.suspense - before.suspense).toBe(-(400 - ic(400)) - 50);
    const { rows: sums } = await db.pool.query<{ made: string; distinct: string }>(
      `SELECT (SELECT COALESCE(SUM(postings_made), 0) FROM recon_file_runs WHERE file_id = $1)::text AS made,
              (SELECT count(*) FROM recon_postings WHERE file_id = $1)::text AS distinct`,
      [resumed.fileId],
    );
    expect(Number(sums[0]?.made)).toBe(Number(sums[0]?.distinct));
    expect(Number(sums[0]?.distinct)).toBe(5); // 3 settles + 1 unexplained + 1 delta
  });

  it('two reports racing to settle one movement: it settles exactly once, and both cash movements post', async () => {
    const s = await spender(db);
    const p = await purchase(db, s, 2_200);
    const before = await balances(db);
    // Different business dates, so different normalized lines: the network settling it twice.
    const a = [lineFor(p)];
    const b = [lineFor(p)];
    const results = await Promise.all([ingestReport(a), ingestReport(b, { businessDate: '2026-12-07' })]);
    expect(results.map((r) => r.recordsMatched).sort()).toEqual([0, 1]);
    expect(results.map((r) => r.breaksOpened).sort()).toEqual([0, 1]);
    expect(await count(`SELECT count(*)::text AS n FROM card_settlement_matches`)).toBe(1);
    const after = await balances(db);
    expect(after.settlement - before.settlement).toBe(-2_200);
    expect(after.payout - before.payout).toBe(declaredNet(a) + declaredNet(b));
  });

  it('the same line in two concurrent reports is one line: it applies once', async () => {
    const s = await spender(db);
    const p = await purchase(db, s, 1_700);
    const before = await balances(db);
    // Same normalized content (cleared_at is not part of it), different bytes: 11's global
    // record dedupe makes it one record, and the per-line lock applies it once.
    const results = await Promise.all([
      ingestReport([lineFor(p)]),
      ingestReport([lineFor(p, { clearedAt: '2026-12-06T23:59:59Z' })]),
    ]);
    expect(results.map((r) => r.outcome)).toEqual(['completed', 'completed']);
    expect(results.reduce((a, r) => a + r.postingsMade, 0)).toBe(1);
    expect(await count(`SELECT count(*)::text AS n FROM recon_postings`)).toBe(1);
    expect(await count(`SELECT count(*)::text AS n FROM recon_breaks`)).toBe(0);
    const after = await balances(db);
    expect(after.settlement - before.settlement).toBe(-1_700);
    expect(after.payout - before.payout).toBe(declaredNet([lineFor(p)]));
  });
});

describe('unsettled card movements (§6.4)', () => {
  it('a movement past the window opens ONE stale_pending break; a later report auto-resolves it', async () => {
    const s = await spender(db);
    const old = await purchase(db, s, 1_800);
    const recent = await purchase(db, s, 600);
    await db.pool.query(`UPDATE card_transactions SET created_at = now() - interval '4 days' WHERE id = $1`, [old.cardTxnId]);

    expect(await run(() => sweepUnsettledCardTransactions({ asOf: new Date() }))).toEqual({ breaksOpened: 1 });
    expect(await run(() => sweepUnsettledCardTransactions({ asOf: new Date() }))).toEqual({ breaksOpened: 0 });
    const { rows: stale } = await db.pool.query<{ card_txn_id: string; rail: string; detected_by_run_id: string | null; state: string; amount_cents: string }>(
      `SELECT card_txn_id, rail, detected_by_run_id, state, amount_cents::text AS amount_cents
         FROM recon_breaks WHERE classification = 'stale_pending'`,
    );
    expect(stale).toEqual([{ card_txn_id: old.cardTxnId, rail: 'card_issuing', detected_by_run_id: null, state: 'open', amount_cents: '1800' }]);
    expect(await count(
      `SELECT count(*)::text AS n FROM outbox_events WHERE type = 'recon.break.opened' AND payload->>'cardTxnId' = $1`,
      [old.cardTxnId],
    )).toBe(1);

    const res = await ingestReport([lineFor(old), lineFor(recent)]);
    const { rows: closed } = await db.pool.query<{ state: string; record_id: string | null }>(
      `SELECT state, record_id FROM recon_breaks WHERE classification = 'stale_pending'`,
    );
    expect(closed[0]?.state).toBe('auto_resolved');
    expect(closed[0]?.record_id).toMatch(/^rrd_/);
    expect(res.recordsMatched).toBe(2);
    expect(await run(() => sweepUnsettledCardTransactions({ asOf: new Date(Date.now() + 10 * 86_400_000) })))
      .toEqual({ breaksOpened: 0 }); // both settled: nothing left to flag, however late
  });
});

describe('discovery (§6.5)', () => {
  it('the nightly run ingests the report in the day prefix, and alarms for a day with none', async () => {
    const s = await spender(db);
    const day = uniqueBusinessDate();
    const p = await purchase(db, s, 1_300);
    await dropReport(day, [lineFor(p)]);
    const ran = await run(() => runNightlyIngest({ businessDate: day, rails: ['card_issuing'] }));
    expect(ran.missing).toEqual([]);
    expect(ran.results).toHaveLength(1);
    expect(ran.results[0]).toMatchObject({ outcome: 'completed', recordsMatched: 1 });

    const quiet = uniqueBusinessDate();
    const none = await run(() => runNightlyIngest({ businessDate: quiet, rails: ['card_issuing'] }));
    expect(none.missing.map((m) => m.rail)).toEqual(['card_issuing']);
    expect(await count(
      `SELECT count(*)::text AS n FROM outbox_events WHERE type = 'recon.file.missing' AND aggregate_id = $1`,
      [`card_issuing:${quiet}`],
    )).toBe(1);
  });
});

describe('report authenticity (plan V5)', () => {
  const rejection = async (fileId: string): Promise<{ state: string; reject_reason: string | null; records: string; events: string }> => {
    const { rows } = await db.pool.query<{ state: string; reject_reason: string | null; records: string; events: string }>(
      `SELECT f.state, f.reject_reason,
              (SELECT count(*) FROM recon_records r WHERE r.first_file_id = f.id)::text AS records,
              (SELECT count(*) FROM outbox_events o WHERE o.type = 'recon.file.rejected' AND o.aggregate_id = f.id)::text AS events
         FROM recon_files f WHERE f.id = $1`,
      [fileId],
    );
    return rows[0] as { state: string; reject_reason: string | null; records: string; events: string };
  };

  it('an unsigned, tampered or wrongly keyed report is rejected unparsed; the genuine one then settles', async () => {
    const s = await spender(db);
    const p = await purchase(db, s, 2_000);
    const lines = [lineFor(p)];
    const genuine = renderIssuerSettlementReport('2026-12-06', lines);
    const before = await balances(db);
    const forged = [
      { why: 'unsigned', opts: { signature: null } },
      { // the network's signature, moved onto bytes that claim more was paid
        why: 'tampered',
        opts: {
          bytes: renderIssuerSettlementReport('2026-12-06', [lineFor(p, { amountCents: 2_400 })]),
          signature: signIssuerReport(genuine),
        },
      },
      { why: 'another key', opts: { signature: createHmac('sha256', 'not-the-network').update(genuine).digest('hex') } },
      { // the webhook key itself: a webhook signature must never pass as a report signature
        why: 'the webhook key',
        opts: { signature: createHmac('sha256', getConfig().cardIssuing.webhookSecret).update(genuine).digest('hex') },
      },
    ];
    // Deliveries of the same bytes are one file to 11 (content hash), each refused on its own run.
    const refusals = new Map<string, number>();
    for (const f of forged) {
      const res = await ingestReport(lines, f.opts);
      expect(res, f.why).toMatchObject({ outcome: 'failed', recordsParsed: 0, postingsMade: 0 });
      refusals.set(res.fileId, (refusals.get(res.fileId) ?? 0) + 1);
      expect(await rejection(res.fileId), f.why).toEqual({
        state: 'rejected', reject_reason: 'settlement_file_unauthenticated', records: '0',
        events: String(refusals.get(res.fileId)),
      });
    }
    expect([...refusals.values()].sort()).toEqual([1, 3]); // the tampered bytes, and the genuine bytes 3×
    expect(await balances(db)).toEqual(before);
    expect(await count(`SELECT count(*)::text AS n FROM card_settlement_matches`)).toBe(0);

    // The same bytes the unsigned delivery carried, now signed: the rejection does not stick.
    const real = await ingestReport(lines);
    expect(real).toMatchObject({ outcome: 'completed', recordsMatched: 1, postingsMade: 1 });
    expect(await cashPostedBy(db, real.fileId)).toBe(declaredNet(lines));
  });

  it('the nightly run refuses an unsigned report in the day prefix and alarms with recon.file.rejected', async () => {
    const s = await spender(db);
    const day = uniqueBusinessDate();
    const p = await purchase(db, s, 1_700);
    await dropReport(day, [lineFor(p)], { signature: null });
    const ran = await run(() => runNightlyIngest({ businessDate: day, rails: ['card_issuing'] }));
    expect(ran.missing).toEqual([]); // a report arrived; its rejection is the alarm (spec §8 #9)
    expect(ran.results).toHaveLength(1);
    expect(ran.results[0]).toMatchObject({ outcome: 'failed', recordsParsed: 0, postingsMade: 0 });
    expect(await rejection((ran.results[0] as { fileId: string }).fileId)).toMatchObject({
      state: 'rejected', reject_reason: 'settlement_file_unauthenticated', events: '1',
    });
    expect(await count(`SELECT count(*)::text AS n FROM card_settlement_matches`)).toBe(0);
  });
});

describe("11's queue resolves issuing breaks unchanged", () => {
  // Generated ids: a digit-heavy literal trips the queue's PAN CHECK on pending_action.
  const operator = newId('usr');
  const approver = newId('usr');
  const versionOf = async (classification: string): Promise<{ id: string; version: number }> => {
    const { rows } = await db.pool.query<{ id: string; version: number }>(
      `SELECT id, version FROM recon_breaks WHERE classification = $1`, [classification],
    );
    return rows[0] as { id: string; version: number };
  };

  it('write_off empties suspense into fee_revenue', async () => {
    await ingestReport([strangerLine(900)]);
    const before = await balances(db);
    const feeBefore = await balance(db, 'acc_fee_revenue_usd');
    const b = await versionOf('unmatched_in_file');
    const r = await run(() => resolveBreak({ breakId: b.id, action: 'write_off', actorId: operator, expectedVersion: b.version, note: 'network will not explain it' }));
    expect(r.state).toBe('resolved');
    expect((await balances(db)).suspense - before.suspense).toBe(900 - ic(900));
    expect(await balance(db, 'acc_fee_revenue_usd') - feeBefore).toBe(-(900 - ic(900)));
  });

  it('match_to_expectation is refused: no expectation explains a card line (plan V5)', async () => {
    await ingestReport([strangerLine(900)]);
    const topup = await pendingTopup(db, { amount: 900 - ic(900) }); // a bank expectation of the same net
    const before = await balances(db);
    const b = await versionOf('unmatched_in_file');
    await expect(run(() => resolveBreak({
      breakId: b.id, action: 'match_to_expectation', actorId: operator, expectedVersion: b.version,
      targetRefId: topup.refId, note: 'it looks like that topup',
    }))).rejects.toMatchObject({ code: 'resolution_action_invalid_for_class' });
    expect(await count(`SELECT count(*)::text AS n FROM recon_breaks WHERE id = $1 AND state = 'open'`, [b.id])).toBe(1);
    expect(await count(
      `SELECT count(*)::text AS n FROM settlement_expectations WHERE ref_id = $1 AND state = 'open'`, [topup.refId],
    )).toBe(1);
    expect(await balances(db)).toEqual(before);
  });

  it('reclassify into a user wallet at or over the threshold needs a second operator', async () => {
    const s = await spender(db);
    await ingestReport([strangerLine(60_000, 'refund')]); // cash came in for no known refund
    const b = await versionOf('unmatched_in_file');
    const proposed = await run(() => resolveBreak({
      breakId: b.id, action: 'reclassify_to_account', actorId: operator,
      expectedVersion: b.version, targetAccountId: s.holder.walletId, note: 'the refund was for this cardholder',
    }));
    expect(proposed.state).toBe('pending_approval');
    const walletBefore = await balance(db, s.holder.walletId);
    const pending = await versionOf('unmatched_in_file');
    const approved = await run(() => approveResolution({
      breakId: b.id, approverId: approver, expectedVersion: pending.version, note: 'agreed',
    }));
    expect(approved.state).toBe('resolved');
    expect(await balance(db, s.holder.walletId) - walletBefore).toBe(60_000 - ic(60_000));
    expect((await balances(db)).suspense).toBe(0);
  });
});
