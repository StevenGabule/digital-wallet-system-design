/**
 * §9.1 — the coverage audit CAN FAIL, which is what makes it an audit: each assertion is
 * driven into failure on a fixture map, the real map parses against the real
 * requirements.md, and a persisted run discharges the §6.7 SQL forms.
 */
import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';
import {
  checkCoverage,
  loadCoverageMap,
  parseRequirementIds,
  recordCoverageRun,
  sqlAssertions,
  type CoverageMap,
} from '../src/coverage.ts';

useTestSchema();

const IDS = ['F1', 'N1', 'M1'];
const passing = new Map([
  ['suite > f1 test', 'passed'],
  ['suite > n1 structural', 'passed'],
  ['suite > n1 external', 'passed'],
  ['suite > m1 test', 'passed'],
]);

const base: CoverageMap = [
  { id: 'F1', statement: 's', disposition: 'owned', claims: [{ split: '03-identity-kyc', role: 'sole', tests: ['suite > f1 test'] }] },
  {
    id: 'N1',
    statement: 's',
    disposition: 'shared',
    claims: [
      { split: '02-ledger-core', role: 'structural half', tests: ['suite > n1 structural'] },
      { split: '11-reconciliation', role: 'external half', tests: ['suite > n1 external'] },
    ],
  },
  { id: 'M1', statement: 's', disposition: 'owned', claims: [{ split: '02-ledger-core', role: 'sole', tests: ['suite > m1 test'] }] },
];

describe('the coverage audit (§9.1)', () => {
  it('a clean fixture passes all three assertions', () => {
    expect(checkCoverage(base, IDS, passing)).toEqual({ ok: true, gaps: [] });
  });

  it('an unclaimed requirement fails the build — the audit can fail', () => {
    const map = base.filter((e) => e.id !== 'N1');
    const result = checkCoverage(map, IDS, passing);
    expect(result.ok).toBe(false);
    expect(result.gaps).toContainEqual(
      expect.objectContaining({ requirementId: 'N1', kind: 'unclaimed' }),
    );
  });

  it('an undeclared double claim fails; a declared shared with two distinct roles passes', () => {
    const doubled: CoverageMap = base.map((e) =>
      e.id === 'F1'
        ? {
            ...e,
            claims: [
              ...e.claims,
              { split: '04-funding-sources', role: 'second claimant', tests: ['suite > f1 test'] },
            ],
          }
        : e,
    );
    const result = checkCoverage(doubled, IDS, passing);
    expect(result.gaps).toContainEqual(
      expect.objectContaining({ requirementId: 'F1', kind: 'undeclared_double_claim' }),
    );
    // N1 as written (shared, two roles) produced no gap in the clean run above.
  });

  it('a shared requirement whose claimants state the same role fails with duplicate_role', () => {
    const dup: CoverageMap = base.map((e) =>
      e.id === 'N1'
        ? {
            ...e,
            claims: e.claims.map((c) => ({ ...c, role: 'the same words' })),
          }
        : e,
    );
    const result = checkCoverage(dup, IDS, passing);
    expect(result.gaps).toContainEqual(
      expect.objectContaining({ requirementId: 'N1', kind: 'duplicate_role' }),
    );
  });

  it('A3 is per claim: a shared requirement with only one passing claimant fails', () => {
    const report = new Map(passing);
    report.set('suite > n1 external', 'failed');
    const result = checkCoverage(base, IDS, report);
    expect(result.gaps).toContainEqual(
      expect.objectContaining({ requirementId: 'N1', kind: 'failing_test' }),
    );
  });

  it('a claim whose test name is absent from the report is missing — identical in effect to failing', () => {
    const report = new Map(passing);
    report.delete('suite > m1 test');
    const result = checkCoverage(base, IDS, report);
    expect(result.ok).toBe(false);
    expect(result.gaps).toContainEqual(
      expect.objectContaining({ requirementId: 'M1', kind: 'missing_test' }),
    );
  });

  it('a claim naming a split not in the manifest fails; an id not in requirements.md fails', () => {
    const bad: CoverageMap = [
      ...base,
      { id: 'F9', statement: 's', disposition: 'owned', claims: [{ split: '99-not-a-split', role: 'sole', tests: ['suite > f1 test'] }] },
    ];
    const result = checkCoverage(bad, IDS, passing);
    expect(result.gaps).toContainEqual(
      expect.objectContaining({ requirementId: 'F9', kind: 'unknown_split' }),
    );
    expect(result.gaps).toContainEqual(
      expect.objectContaining({ requirementId: 'F9', kind: 'unknown_requirement' }),
    );
  });

  it('the REAL map covers every parsed F/N/M/X id, declares the shared four, and names the remaining gap', async () => {
    const { map } = await loadCoverageMap('infra/coverage/requirements.yaml');
    const ids = await parseRequirementIds('requirements.md');
    expect(ids.length).toBeGreaterThanOrEqual(41); // 12 F + 10 N + 9 M + 10 X
    const mapped = new Set(map.map((e) => e.id));
    const missing = ids.filter((id) => !mapped.has(id));
    expect(missing, `unmapped requirement ids: ${missing.join(', ')}`).toEqual([]);

    for (const id of ['N1', 'N6', 'N9', 'M2']) {
      expect(map.find((e) => e.id === id)?.disposition, id).toBe('shared');
    }
    // GAP-1 (N3) is CLOSED: 02 now owns the money-movement latency budget with a real smoke
    // (see its `tests:` entry). What this pins is the shape of a closure — a claim with a
    // discharging test and NO `gap:` key — because "we closed it" must mean the map lost the
    // gap row AND gained a test, never just the former. Any surviving `gap:` row anywhere is
    // still reported by the audit at runtime; that is the live check, this is the structural one.
    const n3 = map.find((e) => e.id === 'N3');
    expect(n3?.gap, 'GAP-1 should be closed, not merely reworded').toBeUndefined();
    expect(n3?.claims.flatMap((c) => c.tests ?? []).length, 'N3 closed with no test').toBeGreaterThan(0);
    const result = checkCoverage(map, ids, new Map());
    // With an empty report everything non-gap fails on missing tests — proving the real
    // map's tests are load-bearing, not decorative.
    expect(result.gaps.some((g) => g.kind === 'missing_test')).toBe(true);
  });

  it('a persisted run discharges the §6.7 SQL assertions and records both hashes', async () => {
    const { runId } = await recordCoverageRun({
      gitSha: 'test-sha',
      map: base,
      mapSha256: 'a'.repeat(64),
      reportSha256: 'b'.repeat(64),
      report: passing,
      result: checkCoverage(base, IDS, passing),
    });
    const sql = await sqlAssertions(runId);
    expect(sql).toEqual({ a1: [], a2: [], a3: [] });

    // Break A3 in a second run: the SQL form catches the missing discharge.
    const { runId: broken } = await recordCoverageRun({
      gitSha: 'test-sha-2',
      map: base,
      mapSha256: 'c'.repeat(64),
      reportSha256: 'd'.repeat(64),
      report: new Map([...passing].filter(([k]) => k !== 'suite > m1 test')),
      result: { ok: false, gaps: [] },
    });
    const sqlBroken = await sqlAssertions(broken);
    expect(sqlBroken.a3).toContainEqual({ requirementId: 'M1', split: '02-ledger-core' });
  });
});
