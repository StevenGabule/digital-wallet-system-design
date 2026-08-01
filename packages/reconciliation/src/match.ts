import type { Money } from '@app/core';
import type { MatchInputRecord, MatchOutcome, OpenExpectation } from './types.ts';

const DAY_MS = 86_400_000;

/**
 * §6.2 — pure, staged, order-independent. Each pass runs to completion across the
 * whole input before the next begins, and every pass iterates in content-hash order,
 * so shuffling the input records cannot change the outcome.
 *
 * Only recordType 'settlement' rows enter the matching passes: a return or a
 * chargeback carries the SAME rail reference as the movement it undoes, and letting
 * it P1-match would settle an expectation the rail just told us bounced. Non-settlement
 * records flow straight to P6 and the ingest layer decides whether 05 already
 * handled them (§6.3 auto-resolutions).
 */
export function matchRecords(
  records: MatchInputRecord[],
  expectations: OpenExpectation[],
  opts: { compositeWindowDays: number; asOf: Date },
): MatchOutcome {
  const out: MatchOutcome = { matched: [], breaks: [] };

  // P0 — within-input dedupe. In production every copy of a sha maps to the SAME
  // recon_records row (the unique index has spoken), so the survivor is arbitrary;
  // picking the smallest id makes the choice content-determined for the shuffle test.
  const bySha = new Map<string, { keep: MatchInputRecord; repeats: number }>();
  for (const r of records) {
    const seen = bySha.get(r.recordSha256);
    if (seen === undefined) bySha.set(r.recordSha256, { keep: r, repeats: 0 });
    else {
      seen.repeats += 1;
      if (r.id < seen.keep.id) seen.keep = r;
    }
  }
  for (const { keep, repeats } of bySha.values()) {
    for (let i = 0; i < repeats; i += 1) {
      out.breaks.push({
        classification: 'duplicate_in_file',
        recordId: keep.id,
        amountCents: keep.grossAmountCents,
      });
    }
  }
  const live = [...bySha.values()]
    .map((v) => v.keep)
    .sort((a, b) => (a.recordSha256 < b.recordSha256 ? -1 : 1));

  const claimedRec = new Set<string>();
  const claimedExp = new Set<string>();
  const matchable = live.filter((r) => r.recordType === 'settlement');
  const openByRef = new Map<string, OpenExpectation>();
  for (const e of expectations) {
    if (e.railReference != null) openByRef.set(e.railReference, e);
  }

  // P1 / P2 / P3 — grouped by rail reference, N records : 1 expectation.
  const groups = new Map<string, MatchInputRecord[]>();
  for (const r of matchable) {
    if (r.railReference == null) continue;
    const g = groups.get(r.railReference);
    if (g === undefined) groups.set(r.railReference, [r]);
    else g.push(r);
  }
  for (const ref of [...groups.keys()].sort()) {
    const exp = openByRef.get(ref);
    if (exp === undefined || claimedExp.has(exp.id)) continue;
    const group = groups.get(ref) as MatchInputRecord[];
    const gross = group.reduce((a, r) => a + r.grossAmountCents, 0);
    const net = group.reduce((a, r) => a + r.netAmountCents, 0);
    if (gross === exp.amountCents) {
      out.matched.push({
        recordIds: group.map((r) => r.id),
        expectationIds: [exp.id],
        pass: net === gross ? 'P1' : 'P2',
      });
    } else {
      out.breaks.push({
        classification: 'amount_mismatch',
        recordId: (group[0] as MatchInputRecord).id,
        expectationId: exp.id,
        amountCents: gross as Money,
        deltaCents: (gross - exp.amountCents) as Money,
      });
    }
    // Claimed either way, so later passes cannot re-use them (§6.2 pseudocode).
    for (const r of group) claimedRec.add(r.id);
    claimedExp.add(exp.id);
  }

  // P4 — batch, 1 record : N expectations. All-or-nothing on the sum: a batch short
  // by one payout is ONE amount_mismatch, never a partial allocation.
  for (const r of matchable) {
    if (claimedRec.has(r.id) || r.batchReference == null) continue;
    const set = expectations.filter(
      (e) => !claimedExp.has(e.id) && e.batchReference === r.batchReference,
    );
    if (set.length === 0) continue;
    const total = set.reduce((a, e) => a + e.amountCents, 0);
    if (total === r.grossAmountCents) {
      out.matched.push({ recordIds: [r.id], expectationIds: set.map((e) => e.id), pass: 'P4' });
    } else {
      out.breaks.push({
        classification: 'amount_mismatch',
        recordId: r.id,
        amountCents: r.grossAmountCents,
        deltaCents: (r.grossAmountCents - total) as Money,
      });
    }
    claimedRec.add(r.id);
    for (const e of set) claimedExp.add(e.id);
  }

  // P5 — composite, last resort, unambiguous only. Two candidates at the same
  // amount is the classic double-payment ambiguity; both go to a human.
  for (const r of matchable) {
    if (claimedRec.has(r.id)) continue;
    const effective = Date.parse(`${r.effectiveDate}T00:00:00Z`);
    const cands = expectations.filter(
      (e) =>
        !claimedExp.has(e.id) &&
        e.direction === r.direction &&
        e.amountCents === r.grossAmountCents &&
        (e.counterpartyRef ?? null) === (r.counterpartyRef ?? null) &&
        Math.abs(e.initiatedAt.getTime() - effective) <= opts.compositeWindowDays * DAY_MS,
    );
    if (cands.length === 1) {
      const exp = cands[0] as OpenExpectation;
      out.matched.push({ recordIds: [r.id], expectationIds: [exp.id], pass: 'P5' });
      claimedRec.add(r.id);
      claimedExp.add(exp.id);
    }
  }

  // P6 — sweep. Every unclaimed record is money the ledger has no entry for;
  // every unclaimed expectation PAST ITS WINDOW is a settlement that never came.
  for (const r of live) {
    if (!claimedRec.has(r.id)) {
      out.breaks.push({
        classification: 'unmatched_in_file',
        recordId: r.id,
        amountCents: r.grossAmountCents,
      });
    }
  }
  for (const e of expectations) {
    if (!claimedExp.has(e.id) && e.expectedBy.getTime() <= opts.asOf.getTime()) {
      out.breaks.push({
        classification: 'unmatched_in_ledger',
        expectationId: e.id,
        amountCents: e.amountCents,
      });
    }
  }
  return out;
}
