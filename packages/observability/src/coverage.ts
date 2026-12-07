/**
 * Split 13 §6.7 — the coverage audit, a runnable artifact. The map is checked in and
 * reviewed like code; the ID list is PARSED from requirements.md, never transcribed; the
 * three assertions run against a real test report and any non-empty result fails the build
 * with the offending IDs.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { AppError } from '@app/core';
import { getPool } from '@app/db';

export interface RequirementClaim {
  readonly split: string;
  readonly role: string;
  readonly tests?: readonly string[];
}
export interface RequirementEntry {
  readonly id: string;
  readonly statement: string;
  readonly disposition: 'owned' | 'shared' | 'excluded';
  readonly claims: readonly RequirementClaim[];
  /** Gap markers (GAP-1…GAP-7): recorded so closing one is a deliberate edit. */
  readonly gap?: string;
}
export type CoverageMap = readonly RequirementEntry[];

export interface CoverageGap {
  readonly requirementId: string;
  readonly kind:
    | 'unclaimed'
    | 'undeclared_double_claim'
    | 'no_test'
    | 'failing_test'
    | 'missing_test'
    | 'unknown_requirement'
    | 'unknown_split'
    | 'duplicate_role'
    | 'declared_gap';
  readonly detail: string;
}

const KNOWN_SPLITS = new Set([
  '01-foundation', '02-ledger-core', '03-identity-kyc', '04-funding-sources',
  '05-external-money-movement', '06-risk-fraud', '07-merchant-payments',
  '08-requests-split-bill', '09-read-side', '10-disputes-support-ops',
  '11-reconciliation', '12-hot-accounts', '13-observability-audit',
  '14-card-issuing', // v2 (F13)
  '15-card-settlement', // v2 (F14)
  '16-card-chargebacks', // v2 (F15)
]);

export async function loadCoverageMap(path: string): Promise<{ map: CoverageMap; sha256: string }> {
  const raw = await readFile(path, 'utf8');
  const parsed = parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error('requirements.yaml must be a list');
  for (const entry of parsed as RequirementEntry[]) {
    if (typeof entry.id !== 'string' || typeof entry.statement !== 'string') {
      throw new Error(`coverage map entry missing id/statement: ${JSON.stringify(entry)}`);
    }
    if (!['owned', 'shared', 'excluded'].includes(entry.disposition)) {
      throw new Error(`coverage map entry ${entry.id}: bad disposition`);
    }
  }
  return {
    map: parsed as CoverageMap,
    sha256: createHash('sha256').update(raw).digest('hex'),
  };
}

/** Every F/N/M/X id named in requirements.md — parsed, not transcribed (§6.7). */
export async function parseRequirementIds(requirementsMdPath: string): Promise<string[]> {
  const raw = await readFile(requirementsMdPath, 'utf8');
  const ids = new Set<string>();
  for (const match of raw.matchAll(/\*\*([FNMX]\d{1,2}b?)\*\*/g)) {
    ids.add(match[1] as string);
  }
  // §7-style headings: "### M1 — Ledger store choice".
  for (const match of raw.matchAll(/^###\s+([FNMX]\d{1,2}b?)\s/gm)) {
    ids.add(match[1] as string);
  }
  return [...ids].sort();
}

/** Vitest JSON report → "suite > name" → outcome. */
export async function loadTestReport(path: string): Promise<Map<string, 'passed' | 'failed' | 'skipped'>> {
  const raw = await readFile(path, 'utf8');
  const report = JSON.parse(raw) as {
    testResults?: Array<{
      assertionResults?: Array<{
        ancestorTitles?: string[];
        fullName?: string;
        title?: string;
        status?: string;
      }>;
    }>;
  };
  const out = new Map<string, 'passed' | 'failed' | 'skipped'>();
  for (const file of report.testResults ?? []) {
    for (const t of file.assertionResults ?? []) {
      // The reporter's own fullName joins with a SPACE (jest-compat); the map's names use
      // vitest's on-screen ' > ' form. Rebuild the latter from ancestorTitles + title.
      const name =
        t.ancestorTitles !== undefined && t.title !== undefined && t.ancestorTitles.length > 0
          ? [...t.ancestorTitles, t.title].join(' > ')
          : (t.fullName ?? t.title ?? '');
      if (name === '') continue;
      const status = t.status === 'passed' ? 'passed' : t.status === 'failed' ? 'failed' : 'skipped';
      out.set(name, status);
    }
  }
  return out;
}

/**
 * The three assertions (§6.7 A1–A3) evaluated in code with the same semantics the SQL has;
 * `recordCoverageRun` persists the run so the SQL forms are ALSO evaluated in the test.
 */
export function checkCoverage(
  map: CoverageMap,
  requirementIds: readonly string[],
  report: Map<string, string>,
): { ok: boolean; gaps: readonly CoverageGap[] } {
  const gaps: CoverageGap[] = [];
  const mapped = new Map(map.map((e) => [e.id, e]));

  // A1 — every F*/N*/M* in requirements.md is present and claimed.
  for (const id of requirementIds) {
    const entry = mapped.get(id);
    if (entry === undefined) {
      gaps.push({ requirementId: id, kind: 'unclaimed', detail: 'absent from the coverage map' });
      continue;
    }
    if (entry.disposition !== 'excluded' && entry.claims.length === 0) {
      gaps.push({ requirementId: id, kind: 'unclaimed', detail: 'no split claims it' });
    }
  }
  for (const entry of map) {
    if (!requirementIds.includes(entry.id)) {
      gaps.push({
        requirementId: entry.id,
        kind: 'unknown_requirement',
        detail: 'not present in requirements.md',
      });
    }
  }

  for (const entry of map) {
    // A2 — more than one claim requires disposition 'shared' with distinct roles.
    if (entry.disposition === 'owned' && entry.claims.length > 1) {
      gaps.push({
        requirementId: entry.id,
        kind: 'undeclared_double_claim',
        detail: `${entry.claims.length} claims under disposition 'owned'`,
      });
    }
    if (entry.disposition === 'shared' && entry.claims.length < 2) {
      gaps.push({
        requirementId: entry.id,
        kind: 'undeclared_double_claim',
        detail: `'shared' with ${entry.claims.length} claim(s)`,
      });
    }
    const roles = new Set<string>();
    for (const claim of entry.claims) {
      if (!KNOWN_SPLITS.has(claim.split)) {
        gaps.push({
          requirementId: entry.id,
          kind: 'unknown_split',
          detail: `claimant ${claim.split} is not in the manifest`,
        });
      }
      if (roles.has(claim.role)) {
        gaps.push({
          requirementId: entry.id,
          kind: 'duplicate_role',
          detail: `two claimants state the same role "${claim.role}"`,
        });
      }
      roles.add(claim.role);
    }

    // A3 — every claim discharged by ≥ 1 test that PASSED in this run. A name absent from
    // the report is `missing` — identical in effect to failing.
    if (entry.disposition === 'excluded') continue;
    if (entry.gap !== undefined) {
      gaps.push({ requirementId: entry.id, kind: 'declared_gap', detail: entry.gap });
      continue;
    }
    for (const claim of entry.claims) {
      const tests = claim.tests ?? [];
      if (tests.length === 0) {
        gaps.push({
          requirementId: entry.id,
          kind: 'no_test',
          detail: `${claim.split} claims it with no discharging test`,
        });
        continue;
      }
      const passed = tests.some((t) => report.get(t) === 'passed');
      if (!passed) {
        const missing = tests.every((t) => !report.has(t));
        gaps.push({
          requirementId: entry.id,
          kind: missing ? 'missing_test' : 'failing_test',
          detail: `${claim.split}: ${tests[0] ?? ''}`,
        });
      }
    }
  }

  // Declared gaps are recorded, not green — but they do not flip `ok`: they are the audit's
  // own findings, present by design until the owning split closes them (§6.7's GAP rows).
  const failing = gaps.filter((g) => g.kind !== 'declared_gap');
  return { ok: failing.length === 0, gaps };
}

/** Persists a run (wallet_ops role) and returns its id. */
export async function recordCoverageRun(input: {
  gitSha: string;
  map: CoverageMap;
  mapSha256: string;
  reportSha256: string;
  report: Map<string, string>;
  result: { ok: boolean; gaps: readonly CoverageGap[] };
}): Promise<{ runId: bigint }> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE wallet_ops');
    const run = await client.query<{ id: string }>(
      `INSERT INTO audit.coverage_runs (git_sha, map_sha256, report_sha256, ok, gap_count)
       VALUES ($1, $2, $3, $4, $5) RETURNING id::text`,
      [input.gitSha, input.mapSha256, input.reportSha256, input.result.ok, input.result.gaps.length],
    );
    const runId = run.rows[0]?.id;
    if (runId === undefined) throw new Error('coverage run insert returned nothing');
    for (const entry of input.map) {
      await client.query(
        `INSERT INTO audit.requirement_coverage (run_id, requirement_id, statement, disposition)
         VALUES ($1, $2, $3, $4)`,
        [runId, entry.id, entry.statement, entry.disposition],
      );
      for (const claim of entry.claims) {
        await client.query(
          `INSERT INTO audit.requirement_claims (run_id, requirement_id, split, role)
           VALUES ($1, $2, $3, $4)`,
          [runId, entry.id, claim.split, claim.role],
        );
        for (const test of claim.tests ?? []) {
          const outcome = input.report.get(test) ?? 'missing';
          await client.query(
            `INSERT INTO audit.coverage_discharge (run_id, requirement_id, split, test_name, outcome)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (run_id, requirement_id, test_name) DO NOTHING`,
            [runId, entry.id, claim.split, test, outcome],
          );
        }
      }
    }
    await client.query('COMMIT');
    return { runId: BigInt(runId) };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** §6.7's three SQL assertions, verbatim shapes, against a persisted run. */
export async function sqlAssertions(runId: bigint): Promise<{
  a1: string[];
  a2: string[];
  a3: Array<{ requirementId: string; split: string }>;
}> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE wallet_ops');
    const a1 = await client.query<{ requirement_id: string }>(
      `SELECT r.requirement_id FROM audit.requirement_coverage r
         LEFT JOIN audit.requirement_claims c USING (run_id, requirement_id)
        WHERE r.run_id = $1 AND r.kind IN ('F','N','M') AND r.disposition <> 'excluded'
        GROUP BY r.requirement_id HAVING count(c.split) = 0`,
      [runId.toString()],
    );
    const a2 = await client.query<{ requirement_id: string }>(
      `SELECT r.requirement_id FROM audit.requirement_coverage r
         JOIN audit.requirement_claims c USING (run_id, requirement_id)
        WHERE r.run_id = $1
        GROUP BY r.requirement_id, r.disposition
       HAVING (r.disposition = 'owned'  AND count(*) <> 1)
           OR (r.disposition = 'shared' AND count(*) < 2)`,
      [runId.toString()],
    );
    const a3 = await client.query<{ requirement_id: string; split: string }>(
      `SELECT c.requirement_id, c.split FROM audit.requirement_claims c
         LEFT JOIN audit.coverage_discharge d
                ON d.run_id = c.run_id AND d.requirement_id = c.requirement_id
               AND d.split = c.split AND d.outcome = 'passed'
        WHERE c.run_id = $1 GROUP BY c.requirement_id, c.split HAVING count(d.*) = 0`,
      [runId.toString()],
    );
    await client.query('COMMIT');
    return {
      a1: a1.rows.map((r) => r.requirement_id),
      a2: a2.rows.map((r) => r.requirement_id),
      a3: a3.rows.map((r) => ({ requirementId: r.requirement_id, split: r.split })),
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export function noCoverageRun(): AppError {
  return new AppError({ code: 'no_coverage_run', httpStatus: 404, message: 'no coverage run recorded' });
}
