/** §9 tests 14–18 — genuinely concurrent, Promise.all (manifest §6.4). */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000 });
import { useTestSchema, useTestServer, idempotencyHeader } from '@app/test-support';
import { allowAllIdentityGate, allowAllRiskGate, ensureChartOfAccounts } from '@app/ledger';
import { acceptRequest, createRequest, declineRequest, sweepExpiredRequests } from '../src/requests.ts';
import { createSplit, getSplit } from '../src/splits.ts';
import { requestRoutes } from '../src/routes.ts';
import type { RequestDeps, SplitView } from '../src/types.ts';
import { balanceOf, outboxOf, run, user, type User } from './helpers.ts';

const db = useTestSchema();
const deps: RequestDeps = { riskGate: allowAllRiskGate, identityGate: allowAllIdentityGate };
const server = useTestServer(requestRoutes(deps));

let creator: User;
let payers: User[];

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
  creator = await user(db, { funded: 0 });
  payers = [];
  for (let i = 0; i < 3; i += 1) payers.push(await user(db, { funded: 10_000 }));
});

const codeOf = (r: PromiseSettledResult<unknown>): string =>
  r.status === 'rejected' ? ((r.reason as { code?: string }).code ?? String(r.reason)) : 'ok';

async function threeWaySplit(totalCents = 3_000): Promise<SplitView> {
  return run(() =>
    createSplit(
      { userId: creator.userId, scopes: [] },
      { totalCents, mode: 'even', participants: payers.map((x) => ({ payer: { userId: x.userId } })) },
    ),
  );
}

const payerOf = (payerId?: string): User => payers.find((x) => x.userId === payerId) as User;

describe('concurrency (§6.4, §8)', () => {
  it('14: two siblings accept simultaneously → both land, requester credited share₁+share₂, two refs', async () => {
    const split = await threeWaySplit();
    const [a, b] = split.participants;
    const results = await Promise.allSettled([
      run(() => acceptRequest({ userId: payerOf(a?.payerId).userId, scopes: [] }, a?.requestId as string, deps)),
      run(() => acceptRequest({ userId: payerOf(b?.payerId).userId, scopes: [] }, b?.requestId as string, deps)),
    ]);
    expect(results.map(codeOf)).toEqual(['ok', 'ok']);
    expect(await balanceOf(db, creator.walletId)).toBe(2_000);

    const refs = results.map((r) =>
      r.status === 'fulfilled' ? (r.value as { transfer: { refId: string } }).transfer.refId : '',
    );
    expect(new Set(refs).size).toBe(2);

    const view = await run(() => getSplit({ userId: creator.userId, scopes: [] }, split.id));
    expect(view.status).toBe('open'); // one sibling still pending
    expect(Number(view.collectedCents)).toBe(2_000);
  });

  it('15: all three accept simultaneously → settled, EXACTLY ONE split.settled event', async () => {
    const split = await threeWaySplit();
    const results = await Promise.allSettled(
      split.participants.map((x) =>
        run(() => acceptRequest({ userId: payerOf(x.payerId).userId, scopes: [] }, x.requestId as string, deps)),
      ),
    );
    expect(results.map(codeOf)).toEqual(['ok', 'ok', 'ok']);
    expect(await balanceOf(db, creator.walletId)).toBe(3_000);

    const view = await run(() => getSplit({ userId: creator.userId, scopes: [] }, split.id));
    expect(view.status).toBe('settled');
    expect(await outboxOf(db, split.id)).toEqual(['split.settled']); // exactly one
  });

  it('16: one idempotency key, two concurrent accepts → ONE transfer', async () => {
    const request = await run(() =>
      createRequest({ userId: creator.userId, scopes: [] }, { payer: { userId: payers[0]?.userId as string }, amountCents: 500 }),
    );
    const key = idempotencyHeader();
    const hit = () =>
      fetch(`${server.url}/v1/requests/${request.id}/accept`, {
        method: 'POST',
        headers: { ...(payers[0] as User).auth, ...key },
      });
    const [first, second] = await Promise.all([hit(), hit()]);
    const statuses = [first.status, second.status].sort((x, y) => x - y);
    // {200, 409 processing} or two replayed 200s — never two transfers (M3).
    expect([[200, 200], [200, 409]]).toContainEqual(statuses);

    const { rows } = await db.pool.query(
      `SELECT id FROM transactions WHERE type = 'p2p_transfer' AND counterparty_id = $1`,
      [creator.userId],
    );
    expect(rows).toHaveLength(1);
    expect(await balanceOf(db, payers[0]?.walletId as string)).toBe(9_500); // debited once
  });

  it('17: accept races decline → exactly one wins; a decline win leaves zero entries', async () => {
    const request = await run(() =>
      createRequest({ userId: creator.userId, scopes: [] }, { payer: { userId: payers[0]?.userId as string }, amountCents: 500 }),
    );
    const payer = payers[0] as User;
    const results = await Promise.allSettled([
      run(() => acceptRequest({ userId: payer.userId, scopes: [] }, request.id, deps)),
      run(() => declineRequest({ userId: payer.userId, scopes: [] }, request.id)),
    ]);
    const codes = results.map(codeOf).sort();
    expect(codes.filter((c) => c === 'ok')).toHaveLength(1);
    expect(codes).toContain('request_not_pending');

    const { rows } = await db.pool.query<{ status: string }>(
      `SELECT status FROM money_requests WHERE id = $1`,
      [request.id],
    );
    if (rows[0]?.status === 'declined') {
      const { rows: entries } = await db.pool.query(
        `SELECT id FROM ledger_entries WHERE account_id = $1 AND direction = 'debit'`,
        [payer.walletId],
      );
      expect(entries).toHaveLength(0);
      expect(await balanceOf(db, creator.walletId)).toBe(0);
    } else {
      expect(await balanceOf(db, creator.walletId)).toBe(500);
    }
  });

  it('18: concurrent creates under one key → one row; concurrent sweeps expire each row once', async () => {
    const key = idempotencyHeader();
    const body = JSON.stringify({ payerUserId: payers[0]?.userId, amountCents: 750 });
    const post = () =>
      fetch(`${server.url}/v1/requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...creator.auth, ...key },
        body,
      });
    const responses = await Promise.all([post(), post()]);
    expect(responses.filter((r) => r.status === 201 || r.status === 409).length).toBe(2);
    const { rows } = await db.pool.query(
      `SELECT id FROM money_requests WHERE requester_id = $1`,
      [creator.userId],
    );
    expect(rows).toHaveLength(1);
    const created = (rows[0] as { id: string }).id;
    expect(await outboxOf(db, created)).toEqual(['request.created']);

    // Two sweepers, one due set — SKIP LOCKED: every row expired exactly once.
    for (let i = 0; i < 5; i += 1) {
      const r = await run(() =>
        createRequest({ userId: creator.userId, scopes: [] }, { payer: { userId: payers[1]?.userId as string }, amountCents: 10 + i }),
      );
      await db.pool.query(`UPDATE money_requests SET expires_at = now() - interval '1 second' WHERE id = $1`, [r.id]);
    }
    await db.pool.query(`UPDATE money_requests SET expires_at = now() - interval '1 second' WHERE id = $1`, [created]);
    const sweeps = await Promise.all([run(() => sweepExpiredRequests()), run(() => sweepExpiredRequests())]);
    expect(sweeps[0].expired + sweeps[1].expired).toBe(6);
    const { rows: events } = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM outbox_events WHERE type = 'request.expired'`,
    );
    expect(Number(events[0]?.n)).toBe(6);
  });
});
