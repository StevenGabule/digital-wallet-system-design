/**
 * §9's log canary, adapted (plan/DoD note): drive a full onboarding with sentinel CIP
 * values, then assert no sentinel reaches any OBSERVABLE artifact — outbox payloads,
 * status history, review rows, screening rows, response bodies, or any TEXT column across
 * 03's tables. Raw stdout capture is impossible in-process (pino writes via sonic-boom fd
 * writes), so the log-line half is enforced structurally: every `log.*` call site in
 * `@app/kyc` is scanned and may only carry keys from the §6.3 allow-list.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { useTestSchema, useTestServer } from '@app/test-support';
import { authHeader } from '@app/test-support';
import { TestClock } from '@app/clock';
import { kycRoutes } from '../src/routes.ts';
import { SimulatedKycProvider } from '../src/providers.ts';
import { SimulatedSanctionsScreener } from '../src/screeners.ts';
import { createVerdictPoller, type KycDeps } from '../src/application.ts';
import { ensureKycKmsKey } from '../src/bootstrap.ts';
import { ctx, person, seedProfile, seedUploadedDocs } from './helpers.ts';

const db = useTestSchema();
const clock = new TestClock(new Date('2026-07-15T00:00:00Z'));
const deps: KycDeps & { provider: SimulatedKycProvider } = {
  clock,
  provider: new SimulatedKycProvider({ clock }),
  screener: new SimulatedSanctionsScreener({ clock }),
};
const server = useTestServer(kycRoutes(deps));

beforeAll(async () => {
  await ensureKycKmsKey();
});

const SENTINELS = ['ZZCANARYNAMEZZ', 'ZZCANARYLASTZZ', '989-89-8989', '1971-03-03'];

describe('the canary', () => {
  it('no sentinel reaches any event, history row, response body, or text column', async () => {
    const id = await seedProfile(db);
    const auth = authHeader({ userId: id });
    const responses: string[] = [];

    const cipRes = await fetch(`${server.url}/v1/kyc/cip`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify(
        person({
          legalFirstName: 'ZZCANARYNAMEZZ',
          legalLastName: 'ZZCANARYLASTZZ',
          dateOfBirth: '1971-03-03',
          governmentId: { type: 'ssn', value: '989-89-8989', issuingCountry: 'US' },
        }),
      ),
    });
    responses.push(await cipRes.text());
    expect(cipRes.status).toBe(202);

    await seedUploadedDocs(db, id);
    const submitRes = await fetch(`${server.url}/v1/kyc/submit`, { method: 'POST', headers: auth });
    responses.push(await submitRes.text());
    expect(submitRes.status).toBe(202);
    await ctx(async () => void (await createVerdictPoller(deps).tick()));

    const statusRes = await fetch(`${server.url}/v1/kyc/status`, { headers: auth });
    responses.push(await statusRes.text());

    // Observable artifacts: every outbox payload + every text column of every 03 table.
    const { rows: events } = await db.pool.query<{ blob: string }>(
      `SELECT type || ' ' || payload::text AS blob FROM outbox_events`,
    );
    const { rows: textCells } = await db.pool.query<{ blob: string | null }>(
      `SELECT string_agg(t, ' ') AS blob FROM (
         SELECT coalesce(status_reason,'') || coalesce(provider_ref,'') AS t FROM kyc_profiles
         UNION ALL SELECT coalesce(event,'') || coalesce(reason_code,'') || coalesce(actor_id,'') FROM kyc_status_history
         UNION ALL SELECT coalesce(matched_list,'') || coalesce(matched_entry_id,'') || coalesce(counterparty_ref,'') FROM sanctions_screenings
         UNION ALL SELECT coalesce(s3_key,'') || coalesce(content_type,'') FROM kyc_documents
       ) cells(t)`,
    );

    const haystack = [
      ...responses,
      ...events.map((e) => e.blob),
      textCells[0]?.blob ?? '',
    ].join('\n');
    expect(haystack.length).toBeGreaterThan(50); // vacuity guard
    for (const sentinel of SENTINELS) {
      expect(haystack, `sentinel ${sentinel} leaked`).not.toContain(sentinel);
    }

    // The subject reached approved — the canary exercised the whole pipeline, not a stub.
    const { rows } = await db.pool.query(
      `SELECT status FROM kyc_profiles WHERE subject_id = $1`,
      [id],
    );
    expect(rows[0]).toMatchObject({ status: 'approved' });
  });

  it('every log call site in @app/kyc carries only §6.3-allowed keys', () => {
    const ALLOWED = new Set([
      'subjectId', 'subjectType', 'status', 'reasonCode', 'providerRef', 'documentId',
      'reviewId', 'screeningId', 'listVersion', 'decision', 'latencyMs', 'correlationId',
      'purpose', 'kind', 'queryFingerprint', 'attempt', 'documentCount', 'alias', 'bucket',
      'err', 'count',
    ]);
    const srcDir = join(import.meta.dirname, '../src');
    const offenders: string[] = [];
    let sites = 0;
    for (const file of readdirSync(srcDir)) {
      if (!file.endsWith('.ts')) continue;
      const source = readFileSync(join(srcDir, file), 'utf8');
      for (const match of source.matchAll(/\blog(?:ger)?\.(?:info|warn|error|debug)\(\s*\{([^}]*)\}/g)) {
        sites += 1;
        const body = match[1] ?? '';
        // Keyed properties: `name:`. Shorthand: a brace whose whole content is bare
        // identifiers. Function ARGUMENTS inside property values must not count as keys.
        const keys = [...body.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:/g)].map((k) => k[1] ?? '');
        if (/^[\sA-Za-z0-9_,]*$/.test(body)) {
          keys.push(...body.split(',').map((s) => s.trim()).filter((s) => s !== ''));
        }
        for (const key of keys) {
          if (key !== '' && !ALLOWED.has(key)) offenders.push(`${file}: ${key}`);
        }
      }
    }
    expect(sites).toBeGreaterThanOrEqual(3); // vacuity guard: the scan found real call sites
    expect(offenders, offenders.join(', ')).toHaveLength(0);
  });
});
