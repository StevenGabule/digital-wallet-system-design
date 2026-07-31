/** §5 — the HTTP surface through the REAL buildServer (envelope, auth chain, error codes). */
import { beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@app/core';
import { authHeader, useTestSchema, useTestServer } from '@app/test-support';
import { TestClock } from '@app/clock';
import { kycRoutes } from '../src/routes.ts';
import { SimulatedKycProvider } from '../src/providers.ts';
import { SimulatedSanctionsScreener } from '../src/screeners.ts';
import { ensureKycKmsKey } from '../src/bootstrap.ts';
import type { KycDeps } from '../src/application.ts';
import { person, seedProfile } from './helpers.ts';

const db = useTestSchema();
const clock = new TestClock(new Date('2026-07-12T00:00:00Z'));
const deps: KycDeps & { provider: SimulatedKycProvider; screener: SimulatedSanctionsScreener } = {
  clock,
  provider: new SimulatedKycProvider({ clock }),
  screener: new SimulatedSanctionsScreener({ clock }),
};
const server = useTestServer(kycRoutes(deps));

beforeAll(async () => {
  await ensureKycKmsKey();
});

async function call(
  method: string,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${server.url}${path}`, {
    method,
    // content-type only WITH a body: Fastify 400s an empty application/json body.
    headers:
      opts.body !== undefined
        ? { 'content-type': 'application/json', ...opts.headers }
        : { ...opts.headers },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

const errCode = (j: Record<string, unknown>): string =>
  ((j.error as { code?: string } | undefined)?.code ?? '');

describe('POST /v1/users', () => {
  it('registers: 201 with userId, opens the profile at unverified', async () => {
    const handle = `newuser${Math.floor(Math.random() * 1e6)}`;
    const res = await call('POST', '/v1/users', {
      body: { handle, phone: '+14155551234', email: `${handle}@example.com` },
    });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ handle, kycStatus: 'unverified' });
    const { rows } = await db.pool.query(
      `SELECT status FROM kyc_profiles WHERE subject_id = $1`,
      [res.json.userId],
    );
    expect(rows[0]).toMatchObject({ status: 'unverified' });
  });

  it('409 handle_taken / phone_taken; 400 validation_failed', async () => {
    const handle = `taken${Math.floor(Math.random() * 1e6)}`;
    const first = await call('POST', '/v1/users', {
      body: { handle, phone: '+14155559999', email: 'a@b.co' },
    });
    expect(first.status).toBe(201);
    const dupHandle = await call('POST', '/v1/users', {
      body: { handle, phone: '+14155559998', email: 'c@d.co' },
    });
    expect([dupHandle.status, errCode(dupHandle.json)]).toEqual([409, 'handle_taken']);
    const dupPhone = await call('POST', '/v1/users', {
      body: { handle: `${handle}b`, phone: '+14155559999', email: 'e@f.co' },
    });
    expect([dupPhone.status, errCode(dupPhone.json)]).toEqual([409, 'phone_taken']);
    const bad = await call('POST', '/v1/users', { body: { handle: 'x', phone: 'nope', email: 'z' } });
    expect(bad.status).toBe(400);
  });
});

describe('subject routes', () => {
  it('cip → 202 with requirements; status reflects it; unauthenticated → 401', async () => {
    const id = await seedProfile(db);
    const auth = authHeader({ userId: id });
    const cip = await call('POST', '/v1/kyc/cip', { body: person(), headers: auth });
    expect(cip.status).toBe(202);
    expect((cip.json.requirements as { code: string; state: string }[])[0]).toMatchObject({
      code: 'cip',
      state: 'satisfied',
    });

    const status = await call('GET', '/v1/kyc/status', { headers: auth });
    expect(status.json).toMatchObject({ subjectId: id, status: 'unverified', canMoveFunds: false });

    const anon = await call('GET', '/v1/kyc/status');
    expect(anon.status).toBe(401);
  });

  it('submit with missing documents → 409 documents_incomplete', async () => {
    const id = await seedProfile(db);
    const auth = authHeader({ userId: id });
    await call('POST', '/v1/kyc/cip', { body: person(), headers: auth });
    const res = await call('POST', '/v1/kyc/submit', { headers: auth });
    expect([res.status, errCode(res.json)]).toEqual([409, 'documents_incomplete']);
  });

  it('document request in a blocked state → 409 invalid_state_transition', async () => {
    const id = await seedProfile(db, { status: 'pending' });
    const res = await call('POST', '/v1/kyc/documents', {
      body: { docType: 'selfie', contentType: 'image/png' },
      headers: authHeader({ userId: id }),
    });
    expect([res.status, errCode(res.json)]).toEqual([409, 'invalid_state_transition']);
  });
});

describe('agent routes and scopes', () => {
  it('subject detail requires kyc:read; carries statusReason and history', async () => {
    const id = await seedProfile(db, { status: 'suspended', statusReason: 'sanctions_hit' });
    const denied = await call('GET', `/v1/kyc/subjects/${id}`, {
      headers: authHeader({ userId: newId('usr'), scopes: ['wallet:read'] }),
    });
    expect(denied.status).toBe(403);

    const ok = await call('GET', `/v1/kyc/subjects/${id}`, {
      headers: authHeader({ userId: newId('usr'), scopes: ['kyc:read'] }),
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ statusReason: 'sanctions_hit' });

    const missing = await call('GET', `/v1/kyc/subjects/${newId('usr')}`, {
      headers: authHeader({ userId: newId('usr'), scopes: ['kyc:read'] }),
    });
    expect([missing.status, errCode(missing.json)]).toEqual([404, 'subject_not_found']);
  });

  it('suspend requires kyc:admin and a reasonCode; reinstate refuses sanctions suspensions', async () => {
    const id = await seedProfile(db, { status: 'approved' });
    const admin = authHeader({ userId: newId('usr'), scopes: ['kyc:admin'] });

    const noReason = await call('POST', `/v1/kyc/subjects/${id}/suspend`, { body: {}, headers: admin });
    expect(noReason.status).toBe(400);

    const ok = await call('POST', `/v1/kyc/subjects/${id}/suspend`, {
      body: { reasonCode: 'ops_request' },
      headers: admin,
    });
    expect(ok.json).toMatchObject({ status: 'suspended' });

    const back = await call('POST', `/v1/kyc/subjects/${id}/reinstate`, { headers: admin });
    expect(back.json).toMatchObject({ status: 'approved' });

    // A sanctions-derived suspension refuses the admin shortcut.
    const sanctioned = await seedProfile(db, { status: 'suspended', statusReason: 'sanctions_hit' });
    const refused = await call('POST', `/v1/kyc/subjects/${sanctioned}/reinstate`, { headers: admin });
    expect([refused.status, errCode(refused.json)]).toEqual([409, 'sanctions_review_required']);
  });

  it('reopen bumps attempt to a max of 3 then 429', async () => {
    const admin = authHeader({ userId: newId('usr'), scopes: ['kyc:admin'] });
    const id = await seedProfile(db, { status: 'rejected' });
    const second = await call('POST', `/v1/kyc/subjects/${id}/reopen`, { headers: admin });
    expect(second.json).toMatchObject({ status: 'unverified', attempt: 2 });

    await db.pool.query(
      `UPDATE kyc_profiles SET status = 'rejected', decided_at = now(), attempt = 3 WHERE subject_id = $1`,
      [id],
    );
    const overLimit = await call('POST', `/v1/kyc/subjects/${id}/reopen`, { headers: admin });
    expect([overLimit.status, errCode(overLimit.json)]).toEqual([429, 'too_many_kyc_attempts']);
  });

  it('review queue lists open reviews for kyc:review and hides them from others', async () => {
    const id = await seedProfile(db);
    await db.pool.query(
      `INSERT INTO kyc_reviews (id, subject_id, kind, required_approvals, sla_due_at)
       VALUES ($1, $2, 'provider_pend', 1, now())`,
      [newId('kyr'), id],
    );
    const denied = await call('GET', '/v1/kyc/reviews', {
      headers: authHeader({ userId: newId('usr'), scopes: ['kyc:read'] }),
    });
    expect(denied.status).toBe(403);
    const ok = await call('GET', '/v1/kyc/reviews', {
      headers: authHeader({ userId: newId('usr'), scopes: ['kyc:review'] }),
    });
    expect((ok.json.reviews as unknown[]).length).toBeGreaterThanOrEqual(1);
  });
});
