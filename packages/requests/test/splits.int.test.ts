/** §9 tests 4–6, 21–24 — allocation in the database, derived status, all-or-nothing. */
import { beforeEach, describe, expect, it } from 'vitest';
import { newId } from '@app/core';
import { useTestSchema } from '@app/test-support';
import { allowAllIdentityGate, allowAllRiskGate, ensureChartOfAccounts } from '@app/ledger';
import { acceptRequest, declineRequest, sweepExpiredRequests } from '../src/requests.ts';
import { cancelSplit, createSplit, getSplit } from '../src/splits.ts';
import type { RequestDeps } from '../src/types.ts';
import { balanceOf, entryCount, outboxOf, run, user, type User } from './helpers.ts';

const db = useTestSchema();
const deps: RequestDeps = { riskGate: allowAllRiskGate, identityGate: allowAllIdentityGate };

let creator: User;
let payers: User[];

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
  creator = await user(db, { funded: 0 });
  payers = [];
  for (let i = 0; i < 3; i += 1) payers.push(await user(db, { funded: 10_000 }));
});

const evenSplit = (totalCents: number, n = payers.length) =>
  run(() =>
    createSplit(
      { userId: creator.userId, scopes: [] },
      { totalCents, mode: 'even', participants: payers.slice(0, n).map((x) => ({ payer: { userId: x.userId } })) },
    ),
  );

describe('zero-cent participants (4–6)', () => {
  it('4+5: 1 cent across 5 → one request, five roster rows; settles on the single accept', async () => {
    for (let i = payers.length; i < 5; i += 1) payers.push(await user(db, { funded: 100 }));
    const split = await evenSplit(1, 5);

    expect(split.participants).toHaveLength(5);
    expect(split.participants.filter((x) => x.requestId !== undefined)).toHaveLength(1);
    expect(split.participants.filter((x) => x.status === 'nothing_owed')).toHaveLength(4);
    const { rows: requests } = await db.pool.query(`SELECT id FROM money_requests WHERE split_id = $1`, [split.id]);
    expect(requests).toHaveLength(1);
    const { rows: zeros } = await db.pool.query(
      `SELECT request_id FROM split_participants WHERE split_id = $1 AND share_cents = 0`,
      [split.id],
    );
    expect(zeros).toHaveLength(4);
    expect(zeros.every((r: { request_id: string | null }) => r.request_id === null)).toBe(true);
    expect(split.status).toBe('open');

    const owing = split.participants.find((x) => x.requestId !== undefined);
    const payer = payers.find((x) => x.userId === owing?.payerId) as User;
    await run(() => acceptRequest({ userId: payer.userId, scopes: [] }, owing?.requestId as string, deps));

    const settled = await run(() => getSplit({ userId: creator.userId, scopes: [] }, split.id));
    expect(settled.status).toBe('settled');
    expect(Number(settled.collectedCents)).toBe(1);
    expect(Number(settled.outstandingCents)).toBe(0);
    expect(await outboxOf(db, split.id)).toEqual(['split.settled']);
  });

  it('6: a raw 0-share row carrying a request_id violates zero_share_has_no_request', async () => {
    const split = await evenSplit(300);
    const { rows } = await db.pool.query<{ id: string }>(
      `SELECT id FROM money_requests WHERE split_id = $1 LIMIT 1`,
      [split.id],
    );
    await expect(
      db.pool.query(
        `INSERT INTO split_participants (split_id, position, payer_id, share_cents, request_id)
         VALUES ($1, 10, $2, 0, $3)`,
        [split.id, newId('usr'), rows[0]?.id],
      ),
    ).rejects.toMatchObject({ constraint: 'zero_share_has_no_request' });
  });
});

describe('creation and the sum (7 for splits, 21, 24)', () => {
  it('7: a five-way split moves no money and writes no entries', async () => {
    for (let i = payers.length; i < 5; i += 1) payers.push(await user(db, { funded: 100 }));
    const entriesBefore = await entryCount(db);
    const balancesBefore = await Promise.all(payers.map((x) => balanceOf(db, x.walletId)));
    await evenSplit(5_000, 5);
    expect(await entryCount(db)).toBe(entriesBefore);
    expect(await Promise.all(payers.map((x) => balanceOf(db, x.walletId)))).toEqual(balancesBefore);
  });

  it('21: custom shares create N requests; wrong sums are 422; raw SQL violating the sum is 23514', async () => {
    const custom = await run(() =>
      createSplit(
        { userId: creator.userId, scopes: [] },
        {
          totalCents: 1_000,
          mode: 'custom',
          participants: [
            { payer: { userId: payers[0]?.userId as string }, shareCents: 700 },
            { payer: { userId: payers[1]?.userId as string }, shareCents: 300 },
          ],
        },
      ),
    );
    expect(custom.participants.map((x) => Number(x.shareCents))).toEqual([700, 300]);
    const { rows } = await db.pool.query(`SELECT id FROM money_requests WHERE split_id = $1`, [custom.id]);
    expect(rows).toHaveLength(2);

    await expect(
      run(() =>
        createSplit(
          { userId: creator.userId, scopes: [] },
          {
            totalCents: 1_000,
            mode: 'custom',
            participants: [
              { payer: { userId: payers[0]?.userId as string }, shareCents: 700 },
              { payer: { userId: payers[1]?.userId as string }, shareCents: 200 },
            ],
          },
        ),
      ),
    ).rejects.toMatchObject({ code: 'shares_do_not_sum_to_total' });

    await expect(
      run(() =>
        createSplit(
          { userId: creator.userId, scopes: [] },
          {
            totalCents: 1_000,
            mode: 'custom',
            participants: [{ payer: { userId: payers[0]?.userId as string } }],
          },
        ),
      ),
    ).rejects.toMatchObject({ code: 'shares_required_for_custom' });

    // The DB backstop: a raw write whose shares miss the total dies at COMMIT — the
    // DEFERRED trigger, not a row CHECK (the message names the sums).
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO bill_splits (id, creator_id, total_cents, mode) VALUES ($1, $2, 500, 'custom')`, [
        'spl_rawviolation00',
        creator.userId,
      ]);
      const rawReq = newId('req');
      await client.query(
        `INSERT INTO money_requests (id, requester_id, payer_id, amount_cents, split_id, expires_at)
         VALUES ($1, $2, $3, 499, 'spl_rawviolation00', now() + interval '1 day')`,
        [rawReq, creator.userId, payers[2]?.userId],
      );
      await client.query(
        `INSERT INTO split_participants (split_id, position, payer_id, share_cents, request_id)
         VALUES ($1, 0, $2, 499, $3)`,
        ['spl_rawviolation00', payers[2]?.userId, rawReq],
      );
      await expect(client.query('COMMIT')).rejects.toMatchObject({
        code: '23514',
        message: expect.stringContaining('shares sum to') as string,
      });
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('24: duplicates, 26 participants, self, unresolvable — each rejected, nothing written', async () => {
    const me = { userId: creator.userId, scopes: [] };
    await expect(
      run(() =>
        createSplit(me, {
          totalCents: 100,
          mode: 'even',
          participants: [
            { payer: { userId: payers[0]?.userId as string } },
            { payer: { handle: payers[0]?.handle as string } }, // same person via a different identifier
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: 'duplicate_participant' });

    await expect(
      run(() =>
        createSplit(me, {
          totalCents: 100,
          mode: 'even',
          participants: [{ payer: { userId: creator.userId } }, { payer: { userId: payers[0]?.userId as string } }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'self_request' });

    const many = Array.from({ length: 26 }, (_, i) => ({ payer: { userId: `usr_${i}` } }));
    await expect(run(() => createSplit(me, { totalCents: 100, mode: 'even', participants: many }))).rejects.toMatchObject(
      { code: 'too_many_participants' },
    );

    const before = await db.pool.query(`SELECT count(*)::int AS n FROM bill_splits`);
    await expect(
      run(() =>
        createSplit(me, {
          totalCents: 100,
          mode: 'even',
          participants: [{ payer: { userId: payers[0]?.userId as string } }, { payer: { handle: 'ghost_handle' } }],
        }),
      ),
    ).rejects.toMatchObject({ code: 'payee_not_found', httpStatus: 404 });
    const after = await db.pool.query(`SELECT count(*)::int AS n FROM bill_splits`);
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n); // all-or-nothing: zero rows anywhere
    const { rows: orphans } = await db.pool.query(`SELECT id FROM money_requests WHERE requester_id = $1`, [
      creator.userId,
    ]);
    expect(orphans).toHaveLength(0);
  });
});

describe('cancel and partial fulfillment (22–23)', () => {
  it('22: cancelling a split kills the pending children only; accepted money stays moved', async () => {
    const split = await evenSplit(3_000); // 1000 each
    const first = split.participants[0];
    const firstPayer = payers.find((x) => x.userId === first?.payerId) as User;
    await run(() => acceptRequest({ userId: firstPayer.userId, scopes: [] }, first?.requestId as string, deps));

    const view = await run(() => cancelSplit({ userId: creator.userId, scopes: [] }, split.id));
    expect(view.status).toBe('cancelled');
    const statuses = view.participants.map((x) => x.status).sort();
    expect(statuses).toEqual(['accepted', 'cancelled', 'cancelled']);
    expect(Number(view.collectedCents)).toBe(1_000);
    expect(await balanceOf(db, creator.walletId)).toBe(1_000); // untouched by the cancel

    // A second cancel is 409 split_not_open (§5's error table).
    await expect(run(() => cancelSplit({ userId: creator.userId, scopes: [] }, split.id))).rejects.toMatchObject({
      code: 'split_not_open',
      httpStatus: 409,
    });
    // Non-creators cannot cancel.
    await expect(run(() => cancelSplit({ userId: firstPayer.userId, scopes: [] }, split.id))).rejects.toMatchObject({
      code: 'not_the_requester',
    });
  });

  it('23: one accept + one decline + one expiry → closed_unsettled, collected = the accepted share', async () => {
    const split = await evenSplit(3_000);
    const [a, b, c] = split.participants;
    const payerOf = (payerId?: string): User => payers.find((x) => x.userId === payerId) as User;

    await run(() => acceptRequest({ userId: payerOf(a?.payerId).userId, scopes: [] }, a?.requestId as string, deps));
    await run(() => declineRequest({ userId: payerOf(b?.payerId).userId, scopes: [] }, b?.requestId as string));
    await db.pool.query(`UPDATE money_requests SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      c?.requestId,
    ]);
    await run(() => sweepExpiredRequests());

    const view = await run(() => getSplit({ userId: creator.userId, scopes: [] }, split.id));
    expect(view.status).toBe('closed_unsettled');
    expect(Number(view.collectedCents)).toBe(1_000);
    expect(Number(view.outstandingCents)).toBe(2_000);
    expect(view.participants.map((x) => x.status).sort()).toEqual(['accepted', 'declined', 'expired']);
    expect(await outboxOf(db, split.id)).toEqual([]); // never settled → no split.settled
  });

  it('a participant may read the split; a stranger gets 404', async () => {
    const split = await evenSplit(300);
    const participant = payers[0] as User;
    const view = await run(() => getSplit({ userId: participant.userId, scopes: [] }, split.id));
    expect(view.id).toBe(split.id);
    const stranger = await user(db, {});
    await expect(run(() => getSplit({ userId: stranger.userId, scopes: [] }, split.id))).rejects.toMatchObject({
      code: 'split_not_found',
      httpStatus: 404,
    });
  });
});
