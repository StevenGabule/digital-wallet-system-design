/** §9 tests 7–13, 19–20, 25 — a request holds no money; acceptance is 02's transfer. */
import { beforeEach, describe, expect, it } from 'vitest';
import { useTestSchema } from '@app/test-support';
import { TestClock } from '@app/clock';
import { p2pIdentityGate, SimulatedSanctionsScreener } from '@app/kyc';
import {
  allowAllIdentityGate,
  allowAllRiskGate,
  ensureChartOfAccounts,
  type RiskGate,
} from '@app/ledger';
import {
  acceptRequest,
  cancelRequest,
  createRequest,
  declineRequest,
  sweepExpiredRequests,
} from '../src/requests.ts';
import type { RequestDeps } from '../src/types.ts';
import { balanceOf, entryCount, outboxOf, run, user, type User } from './helpers.ts';

const db = useTestSchema();
const deps: RequestDeps = { riskGate: allowAllRiskGate, identityGate: allowAllIdentityGate };
const blockGate: RiskGate = { assess: async () => ({ decision: 'block', reason: 'risk_blocked' }) };

let alice: User; // requester
let bob: User; // payer

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
  alice = await user(db, { funded: 0 });
  bob = await user(db, { funded: 10_000 });
});

const makeRequest = (amount = 2_500) =>
  run(() => createRequest({ userId: alice.userId, scopes: [] }, { payer: { userId: bob.userId }, amountCents: amount }));

async function expire(requestId: string): Promise<void> {
  await db.pool.query(`UPDATE money_requests SET expires_at = now() - interval '1 second' WHERE id = $1`, [
    requestId,
  ]);
}

describe('a request holds no money (7)', () => {
  it('creation changes neither balance and writes zero ledger entries', async () => {
    const before = [await balanceOf(db, alice.walletId), await balanceOf(db, bob.walletId)];
    const entriesBefore = await entryCount(db);
    const request = await makeRequest();
    expect(request.status).toBe('pending');
    expect([await balanceOf(db, alice.walletId), await balanceOf(db, bob.walletId)]).toEqual(before);
    expect(await entryCount(db)).toBe(entriesBefore);
    expect(await outboxOf(db, request.id)).toEqual(['request.created']);
    // No hold either — §6.1: no placeHold, no pending_cents movement.
    const { rows: holds } = await db.pool.query(`SELECT id FROM holds`);
    expect(holds).toHaveLength(0);
  });
});

describe('acceptance (8–13)', () => {
  it('8: accept moves the money — two legs, one ref, balances updated, transfer_id set', async () => {
    const request = await makeRequest(2_500);
    const result = await run(() => acceptRequest({ userId: bob.userId, scopes: [] }, request.id, deps));

    expect(result.request.status).toBe('accepted');
    expect(result.request.transferId).toBe(result.transfer.transferId);
    expect(Number(result.transfer.fromAvailableCents)).toBe(7_500);

    const { rows: legs } = await db.pool.query<{ sum: string; n: string }>(
      `SELECT count(*)::text AS n,
              coalesce(sum(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0)::text AS sum
         FROM ledger_entries WHERE ref_id = $1`,
      [result.transfer.refId],
    );
    expect(legs[0]).toMatchObject({ n: '2', sum: '0' });
    expect(await balanceOf(db, alice.walletId)).toBe(2_500);
    expect(await balanceOf(db, bob.walletId)).toBe(7_500);
    expect(await outboxOf(db, request.id)).toEqual(['request.created', 'request.accepted']);
    // 02's own domain event exists alongside, keyed by the transfer.
    expect(await outboxOf(db, result.transfer.transferId)).toContain('transfer.completed');
  });

  it('9: insufficient funds → 422 shape, still pending, ZERO entries and no accepted event', async () => {
    const request = await makeRequest(50_000); // bob has 10k
    await expect(
      run(() => acceptRequest({ userId: bob.userId, scopes: [] }, request.id, deps)),
    ).rejects.toMatchObject({ code: 'insufficient_funds', httpStatus: 422 });

    const { rows } = await db.pool.query<{ status: string; transfer_id: string | null }>(
      `SELECT status, transfer_id FROM money_requests WHERE id = $1`,
      [request.id],
    );
    expect(rows[0]).toMatchObject({ status: 'pending', transfer_id: null });
    expect(await entryCount(db, bob.walletId)).toBe(1); // only the funding credit
    expect(await outboxOf(db, request.id)).toEqual(['request.created']); // nothing else
  });

  it('10: risk block → 403, request survives as pending', async () => {
    const request = await makeRequest();
    await expect(
      run(() => acceptRequest({ userId: bob.userId, scopes: [] }, request.id, { ...deps, riskGate: blockGate })),
    ).rejects.toMatchObject({ code: 'risk_blocked', httpStatus: 403 });
    const { rows } = await db.pool.query<{ status: string }>(
      `SELECT status FROM money_requests WHERE id = $1`,
      [request.id],
    );
    expect(rows[0]?.status).toBe('pending');
  });

  it('11: a non-payer cannot accept; a terminal request cannot transition', async () => {
    const request = await makeRequest();
    const mallory = await user(db, { funded: 10_000 });
    await expect(
      run(() => acceptRequest({ userId: mallory.userId, scopes: [] }, request.id, deps)),
    ).rejects.toMatchObject({ code: 'not_the_payer', httpStatus: 403 });

    await run(() => declineRequest({ userId: bob.userId, scopes: [] }, request.id));
    await expect(
      run(() => acceptRequest({ userId: bob.userId, scopes: [] }, request.id, deps)),
    ).rejects.toMatchObject({ code: 'request_not_pending', httpStatus: 409 });
  });

  it('12: the expiry GATE rejects even when the sweeper has not run', async () => {
    const request = await makeRequest();
    await expire(request.id);
    await expect(
      run(() => acceptRequest({ userId: bob.userId, scopes: [] }, request.id, deps)),
    ).rejects.toMatchObject({ code: 'request_expired', httpStatus: 409 });
    expect(await entryCount(db, bob.walletId)).toBe(1); // funding only
    const { rows } = await db.pool.query<{ status: string }>(
      `SELECT status FROM money_requests WHERE id = $1`,
      [request.id],
    );
    expect(rows[0]?.status).toBe('pending'); // the sweeper materializes; the gate only refuses
  });

  it('13: architecture — @app/requests never imports postEntries/placeHold/settleHold', async () => {
    const { execFileSync } = await import('node:child_process');
    let out = '';
    try {
      out = execFileSync('grep', ['-rnE', 'postEntries|placeHold|settleHold', 'src'], {
        cwd: new URL('..', import.meta.url).pathname,
        encoding: 'utf8',
      });
    } catch {
      // grep exit 1 = zero matches — the pass case.
    }
    expect(out.trim()).toBe('');
  });
});

describe('decline / cancel / sweep (19–20)', () => {
  it('19: decline resolves with an event and no money; cancel is requester-only', async () => {
    const request = await makeRequest();
    const declined = await run(() => declineRequest({ userId: bob.userId, scopes: [] }, request.id));
    expect(declined.status).toBe('declined');
    expect(declined.resolvedAt).toBeInstanceOf(Date);
    expect(await balanceOf(db, bob.walletId)).toBe(10_000);
    expect(await outboxOf(db, request.id)).toEqual(['request.created', 'request.declined']);

    // Replay: repeating the flip returns the same body, no second event (§5).
    const again = await run(() => declineRequest({ userId: bob.userId, scopes: [] }, request.id));
    expect(again.status).toBe('declined');
    expect(await outboxOf(db, request.id)).toEqual(['request.created', 'request.declined']);

    const second = await makeRequest();
    await expect(
      run(() => cancelRequest({ userId: bob.userId, scopes: [] }, second.id)),
    ).rejects.toMatchObject({ code: 'not_the_requester', httpStatus: 403 });
    const cancelled = await run(() => cancelRequest({ userId: alice.userId, scopes: [] }, second.id));
    expect(cancelled.status).toBe('cancelled');
  });

  it('20: the sweeper flips due rows once, with one event each; a second run is a no-op', async () => {
    const a = await makeRequest();
    const b = await makeRequest(100);
    await expire(a.id);
    await expire(b.id);

    const first = await run(() => sweepExpiredRequests());
    expect(first.expired).toBe(2);
    const second = await run(() => sweepExpiredRequests());
    expect(second.expired).toBe(0);

    for (const id of [a.id, b.id]) {
      expect(await outboxOf(db, id)).toEqual(['request.created', 'request.expired']);
      const { rows } = await db.pool.query<{ status: string; resolved_at: Date | null }>(
        `SELECT status, resolved_at FROM money_requests WHERE id = $1`,
        [id],
      );
      expect(rows[0]?.status).toBe('expired');
      expect(rows[0]?.resolved_at).not.toBeNull();
    }
  });
});

describe('gates (25)', () => {
  it('an unapproved requester cannot create; an unapproved payer fails inside the transfer path', async () => {
    const ghost = await user(db, { approved: false });
    await expect(
      run(() => createRequest({ userId: ghost.userId, scopes: [] }, { payer: { userId: bob.userId }, amountCents: 100 })),
    ).rejects.toMatchObject({ httpStatus: 403 });

    // The payer-side gate is 03's real identity gate, exactly as 02's transfer runs it.
    const clock = new TestClock(new Date('2026-08-04T00:00:00Z'));
    const realGate = p2pIdentityGate({ screener: new SimulatedSanctionsScreener({ clock }), clock });
    const broke = await user(db, { funded: 10_000, approved: false });
    const request = await run(() =>
      createRequest({ userId: alice.userId, scopes: [] }, { payer: { userId: broke.userId }, amountCents: 100 }),
    );
    await expect(
      run(() =>
        acceptRequest({ userId: broke.userId, scopes: [] }, request.id, {
          riskGate: allowAllRiskGate,
          identityGate: realGate,
        }),
      ),
    ).rejects.toMatchObject({ httpStatus: 403 });
    const { rows } = await db.pool.query<{ status: string }>(
      `SELECT status FROM money_requests WHERE id = $1`,
      [request.id],
    );
    expect(rows[0]?.status).toBe('pending'); // survives the refusal
  });

  it('self-request and bad amounts are 422; an unresolvable payee is 404', async () => {
    const p = { userId: alice.userId, scopes: [] };
    await expect(run(() => createRequest(p, { payer: { userId: alice.userId }, amountCents: 100 }))).rejects.toMatchObject(
      { code: 'self_request' },
    );
    await expect(run(() => createRequest(p, { payer: { userId: bob.userId }, amountCents: 0 }))).rejects.toMatchObject({
      code: 'invalid_amount',
    });
    await expect(run(() => createRequest(p, { payer: { userId: bob.userId }, amountCents: 10.5 }))).rejects.toMatchObject(
      { code: 'invalid_amount' },
    );
    await expect(
      run(() => createRequest(p, { payer: { handle: 'nobody_here' }, amountCents: 100 })),
    ).rejects.toMatchObject({ code: 'payee_not_found', httpStatus: 404 });
    // Handle and phone resolution ride 02's directory.
    const viaHandle = await run(() => createRequest(p, { payer: { handle: `@${bob.handle}` }, amountCents: 100 }));
    expect(viaHandle.payerId).toBe(bob.userId);
  });

});
