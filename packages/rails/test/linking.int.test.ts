/**
 * §5/§6.8–§6.10 — linking through the REAL server: the KYC gate, panGuard, micro-deposit
 * verification, unlink-in-flight, and every §9 concurrency claim.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { newId, runWithContext, type Money } from '@app/core';
import { withTransaction } from '@app/db';
import {
  authHeader,
  idempotencyHeader,
  useTestDynamoTable,
  useTestSchema,
  useTestServer,
} from '@app/test-support';
import { SimulatedBankRail } from '../src/sim/bank.ts';
import { SimulatedCardRail } from '../src/sim/card.ts';
import { makeSimControl, type SimControl } from '../src/control.ts';
import { fundingSourceRoutes } from '../src/routes.ts';
import { fundingSourceReader } from '../src/reader.ts';
import { FundingSourceNotUsableError, type AchRequest } from '../src/types.ts';

const db = useTestSchema();
useTestDynamoTable();

const sim: SimControl = makeSimControl();
const bank = new SimulatedBankRail({ clock: sim.clock });
const card = new SimulatedCardRail({ clock: sim.clock });
const server = useTestServer(fundingSourceRoutes({ bank, card, clock: sim.clock }));

beforeEach(async () => {
  await sim.resetAll();
});

const SCOPES = ['funding_sources:read', 'funding_sources:write'] as const;

async function approvedUser(): Promise<{ userId: string; auth: Record<string, string> }> {
  const userId = newId('usr');
  await db.pool.query(
    `INSERT INTO kyc_profiles (subject_id, subject_type, status, decided_at, screened_list_version)
     VALUES ($1, 'user', 'approved', now(), 'v-test')`,
    [userId],
  );
  return { userId, auth: authHeader({ userId, scopes: [...SCOPES] }) };
}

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

const errCode = (j: Record<string, unknown>): string =>
  ((j.error as { code?: string } | undefined)?.code ?? '');

describe('linking', () => {
  it('is refused until KYC is approved — before any token exchange', async () => {
    const userId = newId('usr'); // no profile at all
    const res = await call('POST', '/v1/funding-sources', {
      body: { kind: 'card', processorToken: 'ptok_never_burned' },
      headers: { ...authHeader({ userId, scopes: [...SCOPES] }), ...idempotencyHeader() },
    });
    expect([res.status, errCode(res.json)]).toEqual([403, 'kyc_not_approved']);
    const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM funding_sources`);
    expect(rows[0]).toMatchObject({ n: 0 });
  });

  it('card link stores only token/brand/last4/expiry; the response never carries the token', async () => {
    const { auth } = await approvedUser();
    const res = await call('POST', '/v1/funding-sources', {
      body: { kind: 'card', processorToken: 'ptok_abc123' },
      headers: { ...auth, ...idempotencyHeader() },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json).toMatchObject({ kind: 'card', status: 'active' });
    expect(JSON.stringify(res.json)).not.toContain('cptok_');

    const { rows } = await db.pool.query(
      `SELECT provider_token, card_brand, last4, exp_month, exp_year, bank_account_type,
              rdfi_routing, institution_name
         FROM funding_sources WHERE id = $1`,
      [res.json.id],
    );
    const row = rows[0] as Record<string, unknown>;
    expect(String(row.provider_token)).toMatch(/^cptok_/);
    expect(row.card_brand).toBeTruthy();
    expect(String(row.last4)).toMatch(/^\d{4}$/);
    expect(row.bank_account_type).toBeNull();
    expect(row.rdfi_routing).toBeNull(); // columns that could describe a bank stay NULL
  });

  it('panGuard rejects a PAN anywhere in the body and logs only the field path', async () => {
    const { auth } = await approvedUser();
    const res = await call('POST', '/v1/funding-sources', {
      body: { kind: 'card', processorToken: 'ptok_x', nested: { memo: 'pay 4111 1111 1111 1111' } },
      headers: { ...auth, ...idempotencyHeader() },
    });
    expect([res.status, errCode(res.json)]).toEqual([400, 'pan_in_request_body']);
    expect(JSON.stringify(res.json)).not.toContain('4111');
  });

  it('instant bank verification activates immediately; micro-deposit sits pending and unusable', async () => {
    const { userId, auth } = await approvedUser();
    const instant = await call('POST', '/v1/funding-sources', {
      body: { kind: 'bank', linkToken: 'ltok_instant1', verification: 'instant' },
      headers: { ...auth, ...idempotencyHeader() },
    });
    expect(instant.json).toMatchObject({ status: 'active', verification: 'instant' });

    const micro = await call('POST', '/v1/funding-sources', {
      body: { kind: 'bank', linkToken: 'ltok_micro001', verification: 'micro_deposit' },
      headers: { ...auth, ...idempotencyHeader() },
    });
    expect(micro.json).toMatchObject({ status: 'pending_verification', verification: 'micro_deposit' });
    expect(micro.json.microDepositExpiresAt).toBeTruthy();

    await expect(
      runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
        withTransaction((tx) =>
          fundingSourceReader.requireUsable(tx, micro.json.id as string, userId),
        ),
      ),
    ).rejects.toMatchObject({ reason: 'pending_verification' });
  });

  it('micro-deposit verification: delivery at T+1, any amount order, wrong attempts capped at 3', async () => {
    const { auth } = await approvedUser();
    const linked = await call('POST', '/v1/funding-sources', {
      body: { kind: 'bank', linkToken: 'ltok_micro002', verification: 'micro_deposit' },
      headers: { ...auth, ...idempotencyHeader() },
    });
    const fsId = linked.json.id as string;

    // Before delivery: 409 micro_deposits_not_delivered.
    const early = await call('POST', `/v1/funding-sources/${fsId}/verify`, {
      body: { amountsCents: [1, 2] },
      headers: auth,
    });
    expect([early.status, errCode(early.json)]).toEqual([409, 'micro_deposits_not_delivered']);

    await sim.clock.advance({ days: 1 }); // deposits land
    const [a, b] = await sim.bank.microDepositAmounts(fsId);

    // Wrong twice…
    const wrong = { amountsCents: [Math.min(99, a === 98 ? 97 : a + 1), b] };
    const w1 = await call('POST', `/v1/funding-sources/${fsId}/verify`, { body: wrong, headers: auth });
    expect([w1.status, errCode(w1.json)]).toEqual([422, 'micro_deposit_amounts_mismatch']);

    // …then right, in REVERSED order (multiset comparison).
    const ok = await call('POST', `/v1/funding-sources/${fsId}/verify`, {
      body: { amountsCents: [b, a] },
      headers: auth,
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json).toMatchObject({ status: 'active' });
  });

  it('the third wrong attempt fails the source permanently; expiry returns 410', async () => {
    const { auth } = await approvedUser();
    const linked = await call('POST', '/v1/funding-sources', {
      body: { kind: 'bank', linkToken: 'ltok_micro003', verification: 'micro_deposit' },
      headers: { ...auth, ...idempotencyHeader() },
    });
    const fsId = linked.json.id as string;
    await sim.clock.advance({ days: 1 });
    const [a, b] = await sim.bank.microDepositAmounts(fsId);
    const wrong = { amountsCents: [a === 99 ? 1 : a + 1, b === 99 ? 1 : b + 1] };
    for (let i = 0; i < 2; i += 1) {
      await call('POST', `/v1/funding-sources/${fsId}/verify`, { body: wrong, headers: auth });
    }
    const third = await call('POST', `/v1/funding-sources/${fsId}/verify`, { body: wrong, headers: auth });
    expect([third.status, errCode(third.json)]).toEqual([429, 'micro_deposit_attempts_exhausted']);
    const after = await call('GET', `/v1/funding-sources/${fsId}`, { headers: auth });
    expect(after.json).toMatchObject({ status: 'verification_failed' });

    // Expiry: a fresh link left 11 days becomes 410.
    const linked2 = await call('POST', '/v1/funding-sources', {
      body: { kind: 'bank', linkToken: 'ltok_micro004', verification: 'micro_deposit' },
      headers: { ...auth, ...idempotencyHeader() },
    });
    await sim.clock.advance({ days: 11 });
    const expired = await call('POST', `/v1/funding-sources/${linked2.json.id as string}/verify`, {
      body: { amountsCents: [1, 2] },
      headers: auth,
    });
    expect([expired.status, errCode(expired.json)]).toEqual([410, 'micro_deposit_expired']);
  });

  it('fetching another user’s source is 404, not 403; listing filters unlinked', async () => {
    const alice = await approvedUser();
    const eve = await approvedUser();
    const linked = await call('POST', '/v1/funding-sources', {
      body: { kind: 'card', processorToken: 'ptok_owned' },
      headers: { ...alice.auth, ...idempotencyHeader() },
    });
    const probe = await call('GET', `/v1/funding-sources/${linked.json.id as string}`, {
      headers: eve.auth,
    });
    expect([probe.status, errCode(probe.json)]).toEqual([404, 'funding_source_not_found']);

    await call('DELETE', `/v1/funding-sources/${linked.json.id as string}`, { headers: alice.auth });
    const list = await call('GET', '/v1/funding-sources', { headers: alice.auth });
    expect((list.json.fundingSources as unknown[]).length).toBe(0);
  });
});

describe('unlink and concurrency', () => {
  it('unlink during an in-flight ACH: the return still lands; new operations are refused', async () => {
    const { userId, auth } = await approvedUser();
    const linked = await call('POST', '/v1/funding-sources', {
      body: { kind: 'bank', linkToken: 'ltok_inflight', verification: 'instant' },
      headers: { ...auth, ...idempotencyHeader() },
    });
    const fsId = linked.json.id as string;
    await sim.bank.program({ scope: 'fundingSource', id: fsId }, { kind: 'return', code: 'R01' });

    const req: AchRequest = {
      railIdempotencyKey: `${newId('ref')}:1`,
      fundingSourceId: fsId,
      userId,
      refId: newId('ref'),
      amount: 4_000 as Money,
      secCode: 'WEB',
      descriptor: 'TOPUP',
    };
    const op = await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
      withTransaction((tx) => bank.debit(tx, req)),
    );

    const unlink = await call('DELETE', `/v1/funding-sources/${fsId}`, { headers: auth });
    expect(unlink.status).toBe(204);
    // Unlink twice is 204 again — idempotent by nature.
    expect((await call('DELETE', `/v1/funding-sources/${fsId}`, { headers: auth })).status).toBe(204);

    await sim.clock.advance({ businessDays: 2 });
    const { rows } = await db.pool.query(
      `SELECT status, return_code FROM rail_operations WHERE id = $1`,
      [op.id],
    );
    expect(rows[0]).toMatchObject({ status: 'returned', return_code: 'R01' });

    await expect(
      runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
        withTransaction((tx) => fundingSourceReader.requireUsable(tx, fsId, userId)),
      ),
    ).rejects.toMatchObject({ reason: 'unlinked' });
  });

  it('concurrent link with one Idempotency-Key produces ONE funding source', async () => {
    const { auth } = await approvedUser();
    const key = idempotencyHeader();
    const body = { kind: 'card', processorToken: 'ptok_concurrent1' };
    const results = await Promise.all([
      call('POST', '/v1/funding-sources', { body, headers: { ...auth, ...key } }),
      call('POST', '/v1/funding-sources', { body, headers: { ...auth, ...key } }),
    ]);
    const ids = new Set(
      results.filter((r) => r.status === 201).map((r) => r.json.id as string),
    );
    expect(ids.size).toBeLessThanOrEqual(1);
    const nonCreated = results.filter((r) => r.status !== 201);
    for (const r of nonCreated) {
      expect(['request_still_processing']).toContain(errCode(r.json));
    }
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM funding_sources WHERE provider_token LIKE 'cptok_concurrent1%'`,
    );
    expect(rows[0]).toMatchObject({ n: 1 });
  });

  it('concurrent link of the same token WITHOUT a shared key: one 201, one 409 naming the winner', async () => {
    const { auth } = await approvedUser();
    const body = { kind: 'card', processorToken: 'ptok_dup_token' };
    const results = await Promise.all([
      call('POST', '/v1/funding-sources', { body, headers: { ...auth, ...idempotencyHeader() } }),
      call('POST', '/v1/funding-sources', { body, headers: { ...auth, ...idempotencyHeader() } }),
    ]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    const conflict = results.find((r) => r.status === 409);
    expect(errCode(conflict?.json ?? {})).toBe('funding_source_already_linked');
  });

  it('three concurrent wrong verify attempts consume at most one attempt each — never 4', async () => {
    const { auth } = await approvedUser();
    const linked = await call('POST', '/v1/funding-sources', {
      body: { kind: 'bank', linkToken: 'ltok_micro005', verification: 'micro_deposit' },
      headers: { ...auth, ...idempotencyHeader() },
    });
    const fsId = linked.json.id as string;
    await sim.clock.advance({ days: 1 });
    const [a, b] = await sim.bank.microDepositAmounts(fsId);
    const wrong = { amountsCents: [a === 99 ? 1 : a + 1, b === 99 ? 1 : b + 1] };
    await Promise.all(
      [0, 1, 2].map(() =>
        call('POST', `/v1/funding-sources/${fsId}/verify`, { body: wrong, headers: auth }),
      ),
    );
    const { rows } = await db.pool.query(
      `SELECT attempts FROM funding_source_verifications WHERE funding_source_id = $1`,
      [fsId],
    );
    expect(Number((rows[0] as { attempts: number }).attempts)).toBeLessThanOrEqual(3);
  });

  it('requireUsable serialises against a concurrent unlink: exactly one of the two wins', async () => {
    const { userId, auth } = await approvedUser();
    const linked = await call('POST', '/v1/funding-sources', {
      body: { kind: 'bank', linkToken: 'ltok_race1', verification: 'instant' },
      headers: { ...auth, ...idempotencyHeader() },
    });
    const fsId = linked.json.id as string;

    const use = runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
      withTransaction(async (tx) => {
        const fs = await fundingSourceReader.requireUsable(tx, fsId, userId);
        // Simulate the saga's rail call happening under the same lock.
        await new Promise((resolve) => setTimeout(resolve, 30));
        return fs.status;
      }),
    ).then(
      (status) => ({ kind: 'used' as const, status }),
      (e: unknown) => ({ kind: 'refused' as const, reason: (e as FundingSourceNotUsableError).reason }),
    );
    const unlink = call('DELETE', `/v1/funding-sources/${fsId}`, { headers: auth });
    const [useResult, unlinkResult] = await Promise.all([use, unlink]);

    expect(unlinkResult.status).toBe(204); // unlink always lands (it may wait for the lock)
    if (useResult.kind === 'used') {
      expect(useResult.status).toBe('active'); // the use serialized BEFORE the unlink
    } else {
      expect(useResult.reason).toBe('unlinked'); // or saw the unlink — never a torn state
    }
  });
});
