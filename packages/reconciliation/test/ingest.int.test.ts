/**
 * §9 headline + break classes + suspense discipline — real Postgres, real S3.
 * If only one suite in this split survives, it is the first describe block.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 60_000 });
import { useTestSchema } from '@app/test-support';
import { ensureChartOfAccounts } from '@app/ledger';
import { ensureSettlementBucket } from '@app/rails';
import { attachRailReference } from '../src/expectations.ts';
import { ingestSettlementFile } from '../src/ingest.ts';
import { sweepAgedBreaks, sweepStalePending } from '../src/nightly.ts';
import { RunInProgress } from '../src/types.ts';
import {
  achFile, achRow, balances, cardFile, cardSale, codeOf, inTx, nextTrace, pendingTopup, run, uploadFile,
} from './helpers.ts';

const db = useTestSchema();

beforeAll(async () => {
  await ensureSettlementBucket();
});

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

const SUSPENSE = 'acc_suspense_usd';
const CLEARING = 'acc_funding_clearing_usd';

async function snapshot(ids: string[]) {
  const [{ rows: entries }, { rows: postings }, { rows: breaks }, bals] = await Promise.all([
    db.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ledger_entries`),
    db.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM recon_postings`),
    db.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM recon_breaks`),
    balances(db, ids),
  ]);
  return {
    entries: Number(entries[0]?.n), postings: Number(postings[0]?.n),
    breaks: Number(breaks[0]?.n), balances: bals,
  };
}

describe('§9 headline — re-running the same file produces no additional postings', () => {
  it('mixed population: attempt 2 is a structural no_op, byte-identical balances', async () => {
    const clean = await pendingTopup(db, { amount: 10_000 });
    const mismatch = await pendingTopup(db, { amount: 3_000 });
    const late = await pendingTopup(db, {
      amount: 4_200, expectedBy: new Date(Date.now() - 1_000),
    });
    const orphanTrace = nextTrace();
    const dupTrace = nextTrace();
    const dupRow = achRow({ trace: dupTrace, amount: 500 });
    const bytes = achFile([
      achRow({ trace: clean.trace, amount: 10_000, fs: clean.fsId }),
      achRow({ trace: mismatch.trace, amount: 2_999, fs: mismatch.fsId }),
      achRow({ trace: orphanTrace, amount: 7_700 }),
      dupRow,
      dupRow,
    ]);
    const { bucket, key } = await uploadFile(bytes);

    const first = await run(() =>
      ingestSettlementFile({ rail: 'bank_ach', s3Bucket: bucket, s3Key: key, trigger: 'schedule' }));
    expect(first.outcome).toBe('completed');
    expect(first.recordsParsed).toBe(5);
    // settle clean + settle mismatch + delta 1¢ + orphan 7700 + dup survivor 500 = 5 postings
    expect(first.postingsMade).toBe(5);

    const watched = [clean.walletId, mismatch.walletId, late.walletId, SUSPENSE, CLEARING];
    const before = await snapshot(watched);
    expect(before.balances[clean.walletId]).toEqual({ balance: 10_000, pending: 0 });
    expect(before.balances[mismatch.walletId]).toEqual({ balance: 3_000, pending: 0 });
    expect(before.balances[late.walletId]).toEqual({ balance: 0, pending: 4_200 });
    // +7700 orphan, +500 dup survivor, −1 mismatch delta (rail moved less than expected)
    expect(before.balances[SUSPENSE]?.balance).toBe(8_199);

    const { rows: classes } = await db.pool.query<{ classification: string }>(
      `SELECT classification FROM recon_breaks ORDER BY classification`);
    expect(classes.map((c) => c.classification)).toEqual([
      'amount_mismatch', 'duplicate_in_file', 'unmatched_in_file', 'unmatched_in_file',
      'unmatched_in_ledger',
    ]);

    // The rail redelivers the SAME BYTES under a fresh key — content identity must win.
    const redelivered = await uploadFile(bytes);
    const second = await run(() =>
      ingestSettlementFile({ rail: 'bank_ach', s3Bucket: redelivered.bucket, s3Key: redelivered.key, trigger: 'manual' }));
    expect(second.outcome).toBe('no_op');
    expect(second.postingsMade).toBe(0);
    expect(second.fileId).toBe(first.fileId); // same bytes = same file, key irrelevant

    const after = await snapshot(watched);
    expect(after).toEqual(before);
    const { rows: runs } = await db.pool.query<{ outcome: string }>(
      `SELECT outcome FROM recon_file_runs WHERE file_id = $1 ORDER BY attempt_no`, [first.fileId]);
    expect(runs.map((r) => r.outcome)).toEqual(['completed', 'no_op']);
  });

  it('re-running the same file CONCURRENTLY posts once (Promise.all)', async () => {
    const exp = await pendingTopup(db, { amount: 6_000 });
    const { bucket, key } = await uploadFile(achFile([
      achRow({ trace: exp.trace, amount: 6_000, fs: exp.fsId }),
    ]));
    const attempt = () => run(() =>
      ingestSettlementFile({ rail: 'bank_ach', s3Bucket: bucket, s3Key: key, trigger: 'manual' }));
    const results = await Promise.allSettled([attempt(), attempt()]);

    const ok = results.filter((r) => r.status === 'fulfilled')
      .map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof attempt>>>).value);
    const failed = results.filter((r) => r.status === 'rejected')
      .map((r) => (r as PromiseRejectedResult).reason as unknown);
    for (const f of failed) expect(f).toBeInstanceOf(RunInProgress);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    // Exactly one attempt did the posting; any fulfilled sibling was a no_op.
    expect(ok.reduce((a, r) => a + r.postingsMade, 0)).toBe(1);

    expect((await balances(db, [exp.walletId]))[exp.walletId]).toEqual({ balance: 6_000, pending: 0 });
    const { rows } = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM recon_postings WHERE expectation_id = $1`, [exp.expectationId]);
    expect(Number(rows[0]?.n)).toBe(1);
  });

  it('resuming after a mid-run crash posts each match exactly once', async () => {
    const a = await pendingTopup(db, { amount: 2_000 });
    const b = await pendingTopup(db, { amount: 5_000 });
    const { bucket, key } = await uploadFile(achFile([
      achRow({ trace: a.trace, amount: 2_000, fs: a.fsId }),
      achRow({ trace: b.trace, amount: 5_000, fs: b.fsId }),
      achRow({ trace: nextTrace(), amount: 900 }),
    ]));

    const boom = new Error('injected crash');
    await expect(run(() =>
      ingestSettlementFile(
        { rail: 'bank_ach', s3Bucket: bucket, s3Key: key, trigger: 'schedule' },
        { afterApplyUnit: (n) => { if (n === 2) throw boom; } },
      ))).rejects.toThrow('injected crash');

    // Exactly one of the two matches settled before the crash.
    const settled = await balances(db, [a.walletId, b.walletId]);
    const settledCount = [a, b].filter((w) => settled[w.walletId]?.pending === 0).length;
    expect(settledCount).toBe(1);

    // The file sits mid-flight; the next invocation marks the run abandoned and resumes.
    await db.pool.query(
      `UPDATE recon_file_runs SET started_at = started_at - interval '10 minutes'
        WHERE finished_at IS NULL`);
    const resumed = await run(() =>
      ingestSettlementFile({ rail: 'bank_ach', s3Bucket: bucket, s3Key: key, trigger: 'manual' }));
    expect(resumed.outcome).toBe('completed');

    const final = await balances(db, [a.walletId, b.walletId]);
    expect(final[a.walletId]).toEqual({ balance: 2_000, pending: 0 });
    expect(final[b.walletId]).toEqual({ balance: 5_000, pending: 0 });

    // §6.4: Σ postings_made across attempts equals the number of distinct postings.
    const { rows: sums } = await db.pool.query<{ made: string; distinct: string }>(
      `SELECT (SELECT COALESCE(SUM(postings_made), 0) FROM recon_file_runs WHERE file_id = $1)::text AS made,
              (SELECT count(*) FROM recon_postings WHERE file_id = $1)::text AS distinct`,
      [resumed.fileId]);
    expect(Number(sums[0]?.made)).toBe(Number(sums[0]?.distinct));
    const { rows: outcomes } = await db.pool.query<{ outcome: string | null }>(
      `SELECT outcome FROM recon_file_runs WHERE file_id = $1 ORDER BY attempt_no`, [resumed.fileId]);
    expect(outcomes.map((o) => o.outcome)).toEqual(['failed', 'completed']);
  });
});

describe('§9 matching effects and P2', () => {
  it('P2: a card sale settles GROSS while the network kept its fee — fee lands in suspense', async () => {
    const sale = await pendingTopup(db, { amount: 10_000, trace: null, rail: 'card_network' });
    const nref = `net_${Date.now() % 1_000_000}`;
    await db.pool.query(
      `UPDATE settlement_expectations SET rail_reference = $2 WHERE id = $1`,
      [sale.expectationId, nref]);
    const suspenseBefore = (await balances(db, [SUSPENSE]))[SUSPENSE]?.balance ?? 0;
    const { bucket, key } = await uploadFile(cardFile([
      cardSale({ nref, amount: 10_000, ic: 290, nf: 25, fs: sale.fsId }),
    ]));
    const r = await run(() =>
      ingestSettlementFile({ rail: 'card_network', s3Bucket: bucket, s3Key: key, trigger: 'schedule' }));
    expect(r.recordsMatched).toBe(1);
    expect(r.postingsMade).toBe(2); // settle + fee
    const bals = await balances(db, [sale.walletId, SUSPENSE]);
    expect(bals[sale.walletId]).toEqual({ balance: 10_000, pending: 0 });
    // §6.3's fee shape debits suspense (money the network KEPT — an outflow), so the
    // balance moves by −fee; "suspense balance equals the fee" is about magnitude.
    expect(suspenseBefore - (bals[SUSPENSE]?.balance ?? 0)).toBe(315);
    const { rows } = await db.pool.query<{ matched_pass: string }>(
      `SELECT matched_pass FROM recon_records WHERE rail_reference = $1`, [nref]);
    expect(rows[0]?.matched_pass).toBe('P2');
  });

  it('amount_mismatch with delta > 0: settles the expectation, parks the surplus inbound', async () => {
    const exp = await pendingTopup(db, { amount: 3_000 });
    const suspenseBefore = (await balances(db, [SUSPENSE]))[SUSPENSE]?.balance ?? 0;
    const { bucket, key } = await uploadFile(achFile([
      achRow({ trace: exp.trace, amount: 3_250, fs: exp.fsId }),
    ]));
    await run(() =>
      ingestSettlementFile({ rail: 'bank_ach', s3Bucket: bucket, s3Key: key, trigger: 'schedule' }));
    const bals = await balances(db, [exp.walletId, SUSPENSE]);
    expect(bals[exp.walletId]).toEqual({ balance: 3_000, pending: 0 });
    expect((bals[SUSPENSE]?.balance ?? 0) - suspenseBefore).toBe(250);
    const { rows } = await db.pool.query<{ delta_cents: string; suspense_ref_id: string | null }>(
      `SELECT delta_cents::text AS delta_cents, suspense_ref_id FROM recon_breaks
        WHERE expectation_id = $1`, [exp.expectationId]);
    expect(Number(rows[0]?.delta_cents)).toBe(250);
    expect(rows[0]?.suspense_ref_id).toMatch(/^rcn_[0-9a-f]{24}$/);
  });
});

describe('§9 stale_pending and the sweeper', () => {
  it('opens after the window and not before; a late file auto-closes it', async () => {
    const exp = await pendingTopup(db, { amount: 8_000, expectedBy: new Date(Date.now() + 60_000) });

    const early = await run(() => sweepStalePending({ asOf: new Date() }));
    const { rows: none } = await db.pool.query(
      `SELECT 1 FROM recon_breaks WHERE expectation_id = $1`, [exp.expectationId]);
    expect(none).toHaveLength(0);
    expect(early.breaksOpened).toBe(0);

    // Earlier tests leave their own past-window expectations behind; assertions on THIS
    // expectation are scoped, not global.
    const late = await run(() => sweepStalePending({ asOf: new Date(Date.now() + 120_000) }));
    expect(late.breaksOpened).toBeGreaterThanOrEqual(1);
    const staleRows = () => db.pool.query<{ classification: string; state: string; detected_by_run_id: string | null }>(
      `SELECT classification, state, detected_by_run_id FROM recon_breaks
        WHERE expectation_id = $1 AND classification = 'stale_pending'`,
      [exp.expectationId]);
    const { rows: opened } = await staleRows();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      classification: 'stale_pending', state: 'open', detected_by_run_id: null,
    });

    // A second sweep past the window opens nothing new (the unique index has spoken).
    await run(() => sweepStalePending({ asOf: new Date(Date.now() + 120_000) }));
    expect((await staleRows()).rows).toHaveLength(1);

    const { bucket, key } = await uploadFile(achFile([
      achRow({ trace: exp.trace, amount: 8_000, fs: exp.fsId }),
    ]));
    await run(() =>
      ingestSettlementFile({ rail: 'bank_ach', s3Bucket: bucket, s3Key: key, trigger: 'schedule' }));
    const { rows: closed } = await db.pool.query<{ state: string; record_id: string | null }>(
      `SELECT state, record_id FROM recon_breaks WHERE expectation_id = $1`, [exp.expectationId]);
    expect(closed[0]?.state).toBe('auto_resolved');
    expect(closed[0]?.record_id).not.toBeNull();
    const { rows: expRow } = await db.pool.query<{ state: string }>(
      `SELECT state FROM settlement_expectations WHERE id = $1`, [exp.expectationId]);
    expect(expRow[0]?.state).toBe('settled');
  });
});

describe('§9 file handling', () => {
  it('a truncated file writes nothing', async () => {
    const before = await snapshot([SUSPENSE]);
    const good = achFile([achRow({ trace: nextTrace(), amount: 100 })]).toString('utf8');
    const truncated = Buffer.from(good.replace(/^T,1,/m, 'T,9,'));
    const { bucket, key } = await uploadFile(truncated);
    const r = await run(() =>
      ingestSettlementFile({ rail: 'bank_ach', s3Bucket: bucket, s3Key: key, trigger: 'schedule' }));
    expect(r.outcome).toBe('failed');
    const after = await snapshot([SUSPENSE]);
    expect(after.entries).toBe(before.entries);
    const { rows } = await db.pool.query<{ state: string; reject_reason: string }>(
      `SELECT state, reject_reason FROM recon_files WHERE id = $1`, [r.fileId]);
    expect(rows[0]).toEqual({ state: 'rejected', reject_reason: 'settlement_file_truncated' });
    const { rows: evt } = await db.pool.query(
      `SELECT 1 FROM outbox_events WHERE type = 'recon.file.rejected' AND aggregate_id = $1`, [r.fileId]);
    expect(evt).toHaveLength(1);
  });

  it('an amended file re-posts nothing for unchanged records', async () => {
    const kept = await pendingTopup(db, { amount: 1_100 });
    const added = await pendingTopup(db, { amount: 2_200 });
    const keptRow = achRow({ trace: kept.trace, amount: 1_100, fs: kept.fsId });
    const v1 = await uploadFile(achFile([keptRow]));
    const r1 = await run(() =>
      ingestSettlementFile({ rail: 'bank_ach', s3Bucket: v1.bucket, s3Key: v1.key, trigger: 'schedule' }));
    expect(r1.postingsMade).toBe(1);

    const v2 = await uploadFile(achFile([keptRow, achRow({ trace: added.trace, amount: 2_200, fs: added.fsId })]));
    const r2 = await run(() =>
      ingestSettlementFile({ rail: 'bank_ach', s3Bucket: v2.bucket, s3Key: v2.key, trigger: 'schedule' }));
    expect(r2.outcome).toBe('completed'); // different bytes: a NEW file, not a no_op
    expect(r2.postingsMade).toBe(1); // only the added record posts
    const { rows } = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM recon_records WHERE rail_reference IN ($1, $2)`,
      [kept.trace, added.trace]);
    expect(Number(rows[0]?.n)).toBe(2); // the unchanged record was NOT re-ingested
  });

  it('suspense discipline: only unmatched_in_file and amount_mismatch touch suspense', async () => {
    const clean = await pendingTopup(db, { amount: 4_000 });
    const mm = await pendingTopup(db, { amount: 1_000 });
    const ghost = await pendingTopup(db, { amount: 9_999, expectedBy: new Date(Date.now() - 1_000) });
    const before = (await balances(db, [SUSPENSE]))[SUSPENSE]?.balance ?? 0;
    const dup = achRow({ trace: nextTrace(), amount: 600 });
    const { bucket, key } = await uploadFile(achFile([
      achRow({ trace: clean.trace, amount: 4_000, fs: clean.fsId }),
      achRow({ trace: mm.trace, amount: 1_300, fs: mm.fsId }), // +300 delta
      dup, dup, // duplicate + unmatched survivor 600
    ]));
    await run(() =>
      ingestSettlementFile({ rail: 'bank_ach', s3Bucket: bucket, s3Key: key, trigger: 'schedule' }));
    const after = (await balances(db, [SUSPENSE]))[SUSPENSE]?.balance ?? 0;
    // delta 300 + unmatched 600; the clean match, the dup itself, and ghost's
    // unmatched_in_ledger contribute exactly nothing.
    expect(after - before).toBe(900);
    void ghost;
  });
});

describe('errors carry stable codes', () => {
  it('RunInProgress is run_in_progress/409', () => {
    const e = new RunInProgress('rcf_x');
    expect(codeOf(e)).toBe('run_in_progress');
    expect((e as unknown as { httpStatus: number }).httpStatus).toBe(409);
  });

  it('attachRailReference: same value no-op, different value rail_reference_conflict', async () => {
    const exp = await pendingTopup(db, { amount: 100 });
    await inTx((tx) => attachRailReference(tx, { refId: exp.refId, railReference: exp.trace }));
    await expect(
      inTx((tx) => attachRailReference(tx, { refId: exp.refId, railReference: 'someone_elses_trace' })),
    ).rejects.toMatchObject({ code: 'rail_reference_conflict' });
  });

  it('break aging uses business date: an old break raises recon.break.aged', async () => {
    const exp = await pendingTopup(db, { amount: 777, expectedBy: new Date(Date.now() - 1_000) });
    await run(() => sweepStalePending({ asOf: new Date() }));
    // A file three days late cannot launder the age — backdate the business date.
    await db.pool.query(
      `UPDATE recon_breaks SET business_date = business_date - interval '10 days'
        WHERE expectation_id = $1`, [exp.expectationId]);
    const { aged } = await run(() => sweepAgedBreaks({ asOf: new Date() }));
    expect(aged).toBeGreaterThanOrEqual(1);
    const { rows } = await db.pool.query<{ payload: { breakId: string; ageDays: number } }>(
      `SELECT payload FROM outbox_events WHERE type = 'recon.break.aged'`);
    const mine = rows.map((r) => r.payload).find((p) => p.ageDays >= 10);
    expect(mine?.ageDays).toBeGreaterThanOrEqual(10);
  });
});
