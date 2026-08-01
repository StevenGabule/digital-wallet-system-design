/** §9 matching — pure, fixture-driven, no I/O. The staged-vs-greedy guarantees live here. */
import { describe, expect, it } from 'vitest';
import type { Money } from '@app/core';
import { matchRecords } from '../src/match.ts';
import { deriveReconRef, recordSha256 } from '../src/refs.ts';
import type { MatchInputRecord, OpenExpectation } from '../src/types.ts';

const money = (n: number): Money => n as Money;
const asOf = new Date('2026-08-01T04:15:00Z');
const opts = { compositeWindowDays: 3, asOf };

let seq = 0;
function rec(over: Partial<MatchInputRecord> = {}): MatchInputRecord {
  seq += 1;
  const r: MatchInputRecord = {
    id: `rrd_${seq}`,
    recordSha256: `sha_${seq}`,
    railReference: `trace_${seq}`,
    direction: 'inbound',
    grossAmountCents: money(10_000),
    netAmountCents: money(10_000),
    recordType: 'settlement',
    effectiveDate: '2026-07-31',
    ...over,
  };
  return r;
}

function exp(over: Partial<OpenExpectation> = {}): OpenExpectation {
  seq += 1;
  return {
    id: `exp_${seq}`,
    refId: `ref_${seq}`,
    railReference: null,
    direction: 'inbound',
    amountCents: money(10_000),
    initiatedAt: new Date('2026-07-29T15:00:00Z'),
    expectedBy: new Date('2026-08-02T00:00:00Z'),
    ...over,
  };
}

describe('P1/P2 — exact rail reference', () => {
  it('P1 matches 1:1 on reference with equal gross and net', () => {
    const e = exp({ railReference: 't1' });
    const out = matchRecords([rec({ railReference: 't1' })], [e], opts);
    expect(out.matched).toEqual([{ recordIds: [expect.any(String)], expectationIds: [e.id], pass: 'P1' }]);
    expect(out.breaks).toEqual([]);
  });

  it('P1 matches N records to one expectation when the group sums exactly', () => {
    const e = exp({ railReference: 't1', amountCents: money(10_000) });
    const capture = rec({ railReference: 't1', grossAmountCents: money(9_000), netAmountCents: money(9_000) });
    const adjust = rec({ railReference: 't1', grossAmountCents: money(1_000), netAmountCents: money(1_000) });
    const out = matchRecords([capture, adjust], [e], opts);
    expect(out.matched).toHaveLength(1);
    expect(out.matched[0]?.recordIds.sort()).toEqual([capture.id, adjust.id].sort());
    expect(out.matched[0]?.pass).toBe('P1');
  });

  it('a group summing to anything else is one amount_mismatch, and nothing settles', () => {
    const e = exp({ railReference: 't1', amountCents: money(10_000) });
    const out = matchRecords(
      [rec({ railReference: 't1', grossAmountCents: money(9_000), netAmountCents: money(9_000) }),
       rec({ railReference: 't1', grossAmountCents: money(2_000), netAmountCents: money(2_000) })],
      [e],
      opts,
    );
    expect(out.matched).toEqual([]);
    expect(out.breaks).toEqual([
      { classification: 'amount_mismatch', recordId: expect.any(String), expectationId: e.id,
        amountCents: 11_000, deltaCents: 1_000 },
    ]);
  });

  it('P2 matches on gross while the rail settled net', () => {
    const e = exp({ railReference: 't1', amountCents: money(10_000) });
    const out = matchRecords(
      [rec({ railReference: 't1', grossAmountCents: money(10_000), netAmountCents: money(9_710) })],
      [e],
      opts,
    );
    expect(out.matched[0]?.pass).toBe('P2');
  });

  it('zero tolerance: one cent off is amount_mismatch, never a match', () => {
    const e = exp({ railReference: 't1', amountCents: money(10_000) });
    const out = matchRecords(
      [rec({ railReference: 't1', grossAmountCents: money(9_999), netAmountCents: money(9_999) })],
      [e], opts,
    );
    expect(out.matched).toEqual([]);
    expect(out.breaks[0]).toMatchObject({ classification: 'amount_mismatch', deltaCents: -1 });
  });
});

describe('P4 — batch, 1 record : N expectations', () => {
  it('matches one batch record to N expectations summing exactly', () => {
    const batch = [exp({ batchReference: 'b1', amountCents: money(3_000) }),
                   exp({ batchReference: 'b1', amountCents: money(7_000) })];
    const r = rec({ railReference: null, batchReference: 'b1', grossAmountCents: money(10_000), netAmountCents: money(10_000) });
    const out = matchRecords([r], batch, opts);
    expect(out.matched).toHaveLength(1);
    expect(out.matched[0]?.pass).toBe('P4');
    expect(out.matched[0]?.expectationIds.sort()).toEqual(batch.map((e) => e.id).sort());
  });

  it('a batch short by one payout is a SINGLE amount_mismatch settling nothing', () => {
    const batch = [exp({ batchReference: 'b1', amountCents: money(3_000) }),
                   exp({ batchReference: 'b1', amountCents: money(7_000) })];
    const r = rec({ railReference: null, batchReference: 'b1', grossAmountCents: money(7_000), netAmountCents: money(7_000) });
    const out = matchRecords([r], batch, opts);
    expect(out.matched).toEqual([]);
    const mismatches = out.breaks.filter((b) => b.classification === 'amount_mismatch');
    expect(mismatches).toEqual([
      { classification: 'amount_mismatch', recordId: r.id, amountCents: 7_000, deltaCents: -3_000 },
    ]);
  });
});

describe('P5 — composite, unambiguous only', () => {
  const base = {
    railReference: null,
    counterpartyRef: 'fs_abc',
    grossAmountCents: money(5_000),
    netAmountCents: money(5_000),
  };

  it('matches a reference-less record with exactly one candidate', () => {
    const e = exp({ counterpartyRef: 'fs_abc', amountCents: money(5_000) });
    const out = matchRecords([rec(base)], [e], opts);
    expect(out.matched).toEqual([{ recordIds: [expect.any(String)], expectationIds: [e.id], pass: 'P5' }]);
  });

  it('refuses two candidates at the same amount — both stay for a human', () => {
    const twins = [exp({ counterpartyRef: 'fs_abc', amountCents: money(5_000) }),
                   exp({ counterpartyRef: 'fs_abc', amountCents: money(5_000) })];
    const out = matchRecords([rec(base)], twins, opts);
    expect(out.matched).toEqual([]);
    expect(out.breaks).toEqual([
      { classification: 'unmatched_in_file', recordId: expect.any(String), amountCents: 5_000 },
    ]); // the expectations are inside their window: not yet late, no ledger break
  });

  it('a candidate outside the composite window does not qualify', () => {
    const e = exp({ counterpartyRef: 'fs_abc', amountCents: money(5_000),
                    initiatedAt: new Date('2026-07-20T00:00:00Z') });
    const out = matchRecords([rec(base)], [e], opts);
    expect(out.matched).toEqual([]);
  });
});

describe('P0 and the sweep', () => {
  it('a within-file repeat is one duplicate_in_file against the first copy', () => {
    const e = exp({ railReference: 't1' });
    const first = rec({ railReference: 't1', recordSha256: 'same' });
    const repeat = { ...rec({ railReference: 't1' }), recordSha256: 'same' };
    const out = matchRecords([first, repeat], [e], opts);
    expect(out.matched).toHaveLength(1); // the surviving copy still matches
    expect(out.breaks).toEqual([
      { classification: 'duplicate_in_file', recordId: first.id, amountCents: 10_000 },
    ]);
  });

  it('a return NEVER matches, even on an exact rail reference', () => {
    const e = exp({ railReference: 't1' });
    const out = matchRecords(
      [rec({ railReference: 't1', recordType: 'return' })], [e],
      { ...opts, asOf: new Date('2026-09-01T00:00:00Z') },
    );
    expect(out.matched).toEqual([]);
    expect(out.breaks.map((b) => b.classification).sort()).toEqual([
      'unmatched_in_file', 'unmatched_in_ledger',
    ]);
  });

  it('an expectation becomes unmatched_in_ledger only past expected_by', () => {
    const late = exp({ expectedBy: new Date('2026-08-01T00:00:00Z') });
    const early = exp({ expectedBy: new Date('2026-08-02T00:00:00Z') });
    const out = matchRecords([], [late, early], opts);
    expect(out.breaks).toEqual([
      { classification: 'unmatched_in_ledger', expectationId: late.id, amountCents: 10_000 },
    ]);
  });
});

describe('the staged-vs-greedy guarantee', () => {
  it('pass order is independent of record order', () => {
    // A population exercising every pass: P1 pair, P2, P4 batch, P5 single,
    // a mismatch, a duplicate, an orphan record, and a late expectation.
    const e1 = exp({ railReference: 'tA' });
    const e2 = exp({ railReference: 'tB', amountCents: money(20_000) });
    const b1 = exp({ batchReference: 'bX', amountCents: money(4_000) });
    const b2 = exp({ batchReference: 'bX', amountCents: money(6_000) });
    const e5 = exp({ counterpartyRef: 'fs_z', amountCents: money(1_500) });
    // An amount nothing in the file carries, so it stays for the P6 sweep instead of
    // becoming an accidental composite candidate.
    const late = exp({ expectedBy: new Date('2026-07-30T00:00:00Z'), amountCents: money(123_456) });
    const expectations = [e1, e2, b1, b2, e5, late];
    const records = [
      rec({ railReference: 'tA' }),
      rec({ railReference: 'tB', grossAmountCents: money(20_000), netAmountCents: money(19_400) }),
      rec({ railReference: null, batchReference: 'bX', grossAmountCents: money(10_000), netAmountCents: money(10_000) }),
      rec({ railReference: null, counterpartyRef: 'fs_z', grossAmountCents: money(1_500), netAmountCents: money(1_500) }),
      rec({ railReference: null, grossAmountCents: money(777), netAmountCents: money(777), recordSha256: 'dupe' }),
      { ...rec({ railReference: null }), recordSha256: 'dupe', grossAmountCents: money(777), netAmountCents: money(777) },
      rec({ railReference: 'orphan' }),
    ];
    const sortKey = (x: { recordIds?: string[]; recordId?: string; expectationId?: string }): string =>
      JSON.stringify([x.recordIds?.slice().sort(), x.recordId, x.expectationId]);
    const canon = (o: ReturnType<typeof matchRecords>) => ({
      matched: [...o.matched].map((m) => ({ ...m, recordIds: [...m.recordIds].sort(), expectationIds: [...m.expectationIds].sort() }))
        .sort((a, b) => sortKey(a).localeCompare(sortKey(b))),
      breaks: [...o.breaks].sort((a, b) => sortKey(a).localeCompare(sortKey(b))),
    });
    const baseline = canon(matchRecords(records, expectations, opts));
    expect(baseline.matched.map((m) => m.pass).sort()).toEqual(['P1', 'P2', 'P4', 'P5']);
    for (let i = 0; i < 8; i += 1) {
      const shuffled = [...records].sort(() => (((i * 2_654_435_761) ^ seq) % 3) - 1);
      expect(canon(matchRecords(shuffled, expectations, opts))).toEqual(baseline);
    }
  });

  it('P1 beats P5: an exact reference for record B is not consumed by record A’s composite', () => {
    // One expectation. Record A (no reference) would composite-match it; record B
    // holds its exact rail reference. Staged passes give it to B regardless of order.
    const e = exp({ railReference: 'tX', counterpartyRef: 'fs_q', amountCents: money(2_000) });
    const a = rec({ railReference: null, counterpartyRef: 'fs_q', grossAmountCents: money(2_000), netAmountCents: money(2_000) });
    const b = rec({ railReference: 'tX', grossAmountCents: money(2_000), netAmountCents: money(2_000) });
    for (const order of [[a, b], [b, a]]) {
      const out = matchRecords(order, [e], opts);
      expect(out.matched).toEqual([{ recordIds: [b.id], expectationIds: [e.id], pass: 'P1' }]);
      expect(out.breaks).toEqual([
        { classification: 'unmatched_in_file', recordId: a.id, amountCents: 2_000 },
      ]);
    }
  });
});

describe('derived refs and record hashes', () => {
  it('deriveReconRef is deterministic, kind-scoped, and rcn_<24 hex>', () => {
    const a = deriveReconRef('settle', 'ref_1');
    expect(a).toBe(deriveReconRef('settle', 'ref_1'));
    expect(a).not.toBe(deriveReconRef('suspense', 'ref_1'));
    expect(a).toMatch(/^rcn_[0-9a-f]{24}$/);
  });

  it('recordSha256 ignores seq and raw, and sees every normalized field', () => {
    const base = {
      railReference: 't1', direction: 'inbound' as const,
      grossAmountCents: money(100), feeCents: money(0), netAmountCents: money(100),
      currency: 'USD' as const, effectiveDate: '2026-07-31', recordType: 'settlement' as const,
    };
    expect(recordSha256(base)).toBe(recordSha256({ ...base }));
    expect(recordSha256(base)).not.toBe(recordSha256({ ...base, grossAmountCents: money(101), netAmountCents: money(101) }));
    expect(recordSha256(base)).not.toBe(recordSha256({ ...base, returnCode: 'R01', recordType: 'return' }));
  });
});
