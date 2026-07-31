/** §5 through the REAL buildServer — envelope, keyed endpoints, shapes, pagination. */
import { beforeEach, describe, expect, it } from 'vitest';
import { idempotencyHeader, useTestSchema, useTestServer } from '@app/test-support';
import { allowAllIdentityGate, allowAllRiskGate, ensureChartOfAccounts } from '@app/ledger';
import { requestRoutes } from '../src/routes.ts';
import { errCode, run, user, type User } from './helpers.ts';

const db = useTestSchema();
const server = useTestServer(requestRoutes({ riskGate: allowAllRiskGate, identityGate: allowAllIdentityGate }));

let alice: User;
let bob: User;

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
  alice = await user(db, { funded: 0 });
  bob = await user(db, { funded: 10_000 });
});

async function call(
  method: string,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers:
      opts.body !== undefined
        ? { 'content-type': 'application/json', ...opts.headers }
        : { ...opts.headers },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

const idem = () => idempotencyHeader();

async function createViaRoute(amount = 2_500): Promise<string> {
  const res = await call('POST', '/v1/requests', {
    body: { payerHandle: `@${bob.handle}`, amountCents: amount, note: 'dinner' },
    headers: { ...alice.auth, ...idem() },
  });
  expect(res.status).toBe(201);
  return res.json.requestId as string;
}

describe('keyed endpoints (M3)', () => {
  it('missing key → 400; replayed key → the stored response; different body → 422', async () => {
    const bare = await call('POST', '/v1/requests', {
      body: { payerHandle: `@${bob.handle}`, amountCents: 100 },
      headers: alice.auth,
    });
    expect(bare.status).toBe(400);
    expect(errCode(bare.json)).toBe('idempotency_key_required');

    const key = idem();
    const body = { payerHandle: `@${bob.handle}`, amountCents: 100 };
    const first = await call('POST', '/v1/requests', { body, headers: { ...alice.auth, ...key } });
    expect(first.status).toBe(201);
    const replay = await call('POST', '/v1/requests', { body, headers: { ...alice.auth, ...key } });
    expect(replay.status).toBe(201);
    expect(replay.json.requestId).toBe(first.json.requestId); // one row

    const reused = await call('POST', '/v1/requests', {
      body: { payerHandle: `@${bob.handle}`, amountCents: 999 },
      headers: { ...alice.auth, ...key },
    });
    expect(reused.status).toBe(422);
    expect(errCode(reused.json)).toBe('idempotency_key_reused_with_different_body');
  });

  it('a PAN in the note is rejected at the door (the allow-list claim, proven)', async () => {
    const res = await call('POST', '/v1/requests', {
      body: { payerHandle: `@${bob.handle}`, amountCents: 100, note: 'card 4111111111111111 pls' },
      headers: { ...alice.auth, ...idem() },
    });
    expect(res.status).toBe(400);
    expect(errCode(res.json)).toBe('pan_in_request_body');
    const { rows } = await db.pool.query(`SELECT id FROM money_requests`);
    expect(rows).toHaveLength(0);
  });

  it('accept without a key → 400; the §5 accept response carries the receipt balance', async () => {
    const id = await createViaRoute(2_500);
    const noKey = await call('POST', `/v1/requests/${id}/accept`, { headers: bob.auth });
    expect(noKey.status).toBe(400);

    const accepted = await call('POST', `/v1/requests/${id}/accept`, { headers: { ...bob.auth, ...idem() } });
    expect(accepted.status).toBe(200);
    expect(accepted.json).toMatchObject({
      requestId: id,
      status: 'accepted',
      amountCents: 2_500,
      newAvailableBalanceCents: 7_500,
    });
    expect(String(accepted.json.transferId)).toMatch(/^txn_/);
  });
});

describe('reads and lists', () => {
  it('GET by id: parties see it, strangers get 404', async () => {
    const id = await createViaRoute();
    expect((await call('GET', `/v1/requests/${id}`, { headers: alice.auth })).status).toBe(200);
    expect((await call('GET', `/v1/requests/${id}`, { headers: bob.auth })).status).toBe(200);
    const stranger = await user(db, {});
    const denied = await call('GET', `/v1/requests/${id}`, { headers: stranger.auth });
    expect(denied.status).toBe(404);
    expect(errCode(denied.json)).toBe('request_not_found');
  });

  it('list requires role, filters by status, and pages by keyset cursor', async () => {
    for (let i = 0; i < 7; i += 1) await createViaRoute(100 + i);
    const noRole = await call('GET', '/v1/requests', { headers: alice.auth });
    expect(noRole.status).toBe(400);

    const page1 = await call('GET', '/v1/requests?role=requester&limit=4', { headers: alice.auth });
    expect(page1.status).toBe(200);
    expect((page1.json.requests as unknown[]).length).toBe(4);
    const cursor = page1.json.nextCursor as string;
    expect(cursor).toBeDefined();

    const page2 = await call('GET', `/v1/requests?role=requester&limit=4&cursor=${encodeURIComponent(cursor)}`, {
      headers: alice.auth,
    });
    expect((page2.json.requests as unknown[]).length).toBe(3);
    expect(page2.json.nextCursor).toBeUndefined();

    const ids1 = (page1.json.requests as { requestId: string }[]).map((r) => r.requestId);
    const ids2 = (page2.json.requests as { requestId: string }[]).map((r) => r.requestId);
    expect(new Set([...ids1, ...ids2]).size).toBe(7); // no overlap, no loss

    // The payer sees the same rows under role=payer; status filter narrows.
    const payerView = await call('GET', '/v1/requests?role=payer&status=pending', { headers: bob.auth });
    expect((payerView.json.requests as unknown[]).length).toBe(7);
    const none = await call('GET', '/v1/requests?role=payer&status=accepted', { headers: bob.auth });
    expect((none.json.requests as unknown[]).length).toBe(0);
  });
});

describe('splits over HTTP', () => {
  it('the §5 create example shape: even 1000 over three → 334/333/333, then cancel', async () => {
    const carol = await user(db, { funded: 0 });
    const res = await call('POST', '/v1/bill-splits', {
      body: {
        totalCents: 1_000,
        mode: 'even',
        memo: 'taxi',
        participants: [{ payerHandle: `@${bob.handle}` }, { payerHandle: carol.handle }, { payerUserId: (await user(db, {})).userId }],
      },
      headers: { ...alice.auth, ...idem() },
    });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ status: 'open', totalCents: 1_000, collectedCents: 0, outstandingCents: 1_000 });
    const participants = res.json.participants as { position: number; shareCents: number; requestId: string; status: string }[];
    expect(participants.map((x) => x.shareCents)).toEqual([334, 333, 333]);
    expect(participants.every((x) => x.status === 'pending')).toBe(true);

    const splitId = res.json.splitId as string;
    const cancelled = await call('POST', `/v1/bill-splits/${splitId}/cancel`, { headers: alice.auth });
    expect(cancelled.status).toBe(200);
    expect(cancelled.json.status).toBe('cancelled');
    const again = await call('POST', `/v1/bill-splits/${splitId}/cancel`, { headers: alice.auth });
    expect(again.status).toBe(409);
    expect(errCode(again.json)).toBe('split_not_open');
  });

  it('participants read the split; strangers 404', async () => {
    const res = await call('POST', '/v1/bill-splits', {
      body: { totalCents: 500, mode: 'even', participants: [{ payerUserId: bob.userId }] },
      headers: { ...alice.auth, ...idem() },
    });
    const splitId = res.json.splitId as string;
    expect((await call('GET', `/v1/bill-splits/${splitId}`, { headers: bob.auth })).status).toBe(200);
    const stranger = await user(db, {});
    expect((await call('GET', `/v1/bill-splits/${splitId}`, { headers: stranger.auth })).status).toBe(404);
  });
});
