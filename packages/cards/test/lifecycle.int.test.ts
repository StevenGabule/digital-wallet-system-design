/**
 * Split 14 §6.4–§6.6 — what happens to an authorization after the decision: increments,
 * reversals, clearings (exact, partial, over, split, forced, duplicate), refunds, expiry.
 * Every money assertion is made against the ledger-derived account rows.
 */
import { withTransaction } from '@app/db';
import { claimExpiredHolds, releaseHold } from '@app/ledger';
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { cancelCard } from '../src/cards.ts';
import { CARD_SETTLEMENT, SUSPENSE } from '../src/movements.ts';
import { expireCardAuthorizations } from '../src/network.ts';
import { IssuingNetworkDriver } from '../src/network-driver.ts';
import {
  authorizationRow,
  balanceOf,
  cardholder,
  countRows,
  decision,
  deliver,
  issued,
  pendingHolds,
  receipt,
  setMode,
  wallet,
  withCtx,
} from './helpers.ts';

const db = useTestSchema();
const network = new IssuingNetworkDriver();

beforeEach(async () => {
  await setMode(db, 'full');
});

async function approved(token: string, amountCents: number, authorizationId: string): Promise<string> {
  const r = decision(await deliver(await network.authorize(token, { amountCents, authorizationId })));
  expect(r.approved).toBe(true);
  return r.authorizationId as string;
}

async function outboxTypes(): Promise<string[]> {
  const { rows } = await db.pool.query<{ type: string }>(
    `SELECT type FROM outbox_events WHERE type LIKE 'card.%' ORDER BY seq`,
  );
  return rows.map((r) => r.type);
}

async function backdate(authorizationId: string): Promise<void> {
  await db.pool.query(
    `UPDATE card_authorizations SET expires_at = now() - interval '1 minute' WHERE id = $1`,
    [authorizationId],
  );
  await db.pool.query(
    `UPDATE holds SET expires_at = now() - interval '1 minute'
      WHERE id = (SELECT hold_id FROM card_authorizations WHERE id = $1)`,
    [authorizationId],
  );
}

describe('incremental authorization (§6.4)', () => {
  it('approves into ONE re-placed hold for the new total, under the next saga id', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const iau = await approved(token, 2_000, 'nau_incr0001');
    const r = decision(await deliver(await network.increment(token, 'nau_incr0001', 500)));
    expect(r).toMatchObject({ approved: true, authorizationId: iau, amount: 2_500 });
    const holds = await pendingHolds(db, holder.walletId);
    expect(holds).toEqual([expect.objectContaining({ amount: 2_500, sagaId: `${iau}:2` })]);
    expect(await authorizationRow(db, iau)).toMatchObject({ approved: 2_500, holdSeq: 2, status: 'approved' });
    expect((await wallet(db, holder.walletId)).available).toBe(7_500);
  });

  it('a declined increment keeps the original reservation exactly as it was', async () => {
    const holder = await cardholder(db, 3_000);
    const { token } = await issued(db, holder);
    const iau = await approved(token, 2_000, 'nau_incr0002');
    const before = await pendingHolds(db, holder.walletId);
    const r = decision(await deliver(await network.increment(token, 'nau_incr0002', 1_500)));
    expect(r).toMatchObject({ approved: false, reason: 'insufficient_funds', authorizationId: iau, amount: 2_000 });
    expect(await pendingHolds(db, holder.walletId)).toEqual(before);
    expect(await authorizationRow(db, iau)).toMatchObject({ approved: 2_000, holdSeq: 1 });
  });

  it('an increment against an authorization that is not open is declined authorization_not_open', async () => {
    const holder = await cardholder(db, 3_000);
    const { token } = await issued(db, holder);
    const r = decision(await deliver(await network.increment(token, 'nau_neverseen', 100)));
    expect(r).toMatchObject({ approved: false, reason: 'authorization_not_open', authorizationId: null });
  });

  it('the per-transaction limit applies to the NEW total', async () => {
    const holder = await cardholder(db, 1_000_000);
    const { token } = await issued(db, holder); // default per-txn limit $2,500
    await approved(token, 200_000, 'nau_incr0003');
    const r = decision(await deliver(await network.increment(token, 'nau_incr0003', 60_000)));
    expect(r.reason).toBe('exceeds_transaction_limit');
  });
});

describe('reversal (§6.6)', () => {
  it('a partial reversal re-reserves the remainder; a full one releases it all', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const iau = await approved(token, 5_000, 'nau_rev0001');
    expect(receipt(await deliver(await network.reverse(token, 'nau_rev0001', 2_000))).outcome).toBe('partially_released');
    expect(await pendingHolds(db, holder.walletId)).toEqual([expect.objectContaining({ amount: 3_000 })]);
    expect(await authorizationRow(db, iau)).toMatchObject({ status: 'approved', approved: 3_000 });

    expect(receipt(await deliver(await network.reverse(token, 'nau_rev0001'))).outcome).toBe('released');
    expect(await pendingHolds(db, holder.walletId)).toEqual([]);
    expect(await authorizationRow(db, iau)).toMatchObject({ status: 'reversed' });
    expect(await wallet(db, holder.walletId)).toMatchObject({ balance: 10_000, available: 10_000 });
  });

  it('a reversal for an unknown or closed authorization is acknowledged and ignored', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    expect(receipt(await deliver(await network.reverse(token, 'nau_nothing'))).outcome).toBe('ignored');
    await approved(token, 1_000, 'nau_rev0002');
    await deliver(await network.reverse(token, 'nau_rev0002'));
    expect(receipt(await deliver(await network.reverse(token, 'nau_rev0002'))).outcome).toBe('ignored');
  });
});

describe('clearing (§6.5)', () => {
  it('exact: the hold is released and the purchase posts as one card_purchase header', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const iau = await approved(token, 2_000, 'nau_clr0001');
    const r = receipt(await deliver(await network.clear(token, { authorizationId: 'nau_clr0001', amountCents: 2_000 })));
    expect(r.outcome).toBe('captured');
    expect(await wallet(db, holder.walletId)).toMatchObject({ balance: 8_000, pending: 0, available: 8_000 });
    expect(await balanceOf(db, CARD_SETTLEMENT)).toBe(2_000);
    expect(await authorizationRow(db, iau)).toMatchObject({ status: 'closed', captured: 2_000 });
    const { rows } = await db.pool.query<{ type: string; note: string; kind: string; wallet_cents: string }>(
      `SELECT t.type, t.note, c.kind, c.wallet_cents::text AS wallet_cents
         FROM card_transactions c JOIN transactions t ON t.id = c.txn_id WHERE c.id = $1`,
      [r.cardTransactionId],
    );
    expect(rows[0]).toEqual({ type: 'card_purchase', note: 'BLUE BOTTLE COFFEE', kind: 'capture', wallet_cents: '2000' });
    expect(await outboxTypes()).toContain('card.purchase.captured');
  });

  it('partial and final (a fuel pre-authorization): the unused remainder is released', async () => {
    const holder = await cardholder(db, 20_000);
    const { token } = await issued(db, holder);
    await approved(token, 10_000, 'nau_clr0002');
    await deliver(await network.clear(token, { authorizationId: 'nau_clr0002', amountCents: 4_500 }));
    expect(await wallet(db, holder.walletId)).toMatchObject({ balance: 15_500, available: 15_500 });
    expect(await pendingHolds(db, holder.walletId)).toEqual([]);
  });

  it('over-capture (a tip): the merchant takes more than was authorized and the wallet pays it', async () => {
    const holder = await cardholder(db, 20_000);
    const { token } = await issued(db, holder);
    const iau = await approved(token, 5_000, 'nau_clr0003');
    await deliver(await network.clear(token, { authorizationId: 'nau_clr0003', amountCents: 6_000 }));
    expect(await wallet(db, holder.walletId)).toMatchObject({ balance: 14_000, available: 14_000 });
    expect(await authorizationRow(db, iau)).toMatchObject({ status: 'closed', captured: 6_000 });
  });

  it('split shipment: a non-final clearing keeps the remainder reserved for the next one', async () => {
    const holder = await cardholder(db, 20_000);
    const { token } = await issued(db, holder);
    const iau = await approved(token, 10_000, 'nau_clr0004');
    await deliver(await network.clear(token, { authorizationId: 'nau_clr0004', amountCents: 3_000, final: false }));
    expect(await authorizationRow(db, iau)).toMatchObject({ status: 'approved', captured: 3_000, holdSeq: 2 });
    expect(await pendingHolds(db, holder.walletId)).toEqual([expect.objectContaining({ amount: 7_000, sagaId: `${iau}:2` })]);
    expect((await wallet(db, holder.walletId)).available).toBe(10_000);

    await deliver(await network.clear(token, { authorizationId: 'nau_clr0004', amountCents: 7_000 }));
    expect(await authorizationRow(db, iau)).toMatchObject({ status: 'closed', captured: 10_000 });
    expect(await wallet(db, holder.walletId)).toMatchObject({ balance: 10_000, available: 10_000 });
    expect(await countRows(db, 'card_transactions')).toBe(2);
  });

  it('force capture: no authorization, the wallet pays and suspense fronts any shortfall', async () => {
    const holder = await cardholder(db, 1_000);
    const { token } = await issued(db, holder);
    const r = receipt(await deliver(await network.clear(token, { authorizationId: null, amountCents: 3_000 })));
    expect(r.outcome).toBe('force_captured');
    expect(await wallet(db, holder.walletId)).toMatchObject({ balance: 0, available: 0 });
    expect(await balanceOf(db, SUSPENSE)).toBe(-2_000);
    expect(await balanceOf(db, CARD_SETTLEMENT)).toBe(3_000);
    const { rows } = await db.pool.query<{ kind: string; wallet_cents: string; suspense_cents: string }>(
      `SELECT kind, wallet_cents::text AS wallet_cents, suspense_cents::text AS suspense_cents
         FROM card_transactions WHERE id = $1`,
      [r.cardTransactionId],
    );
    expect(rows[0]).toEqual({ kind: 'force_capture', wallet_cents: '1000', suspense_cents: '2000' });
    expect(await outboxTypes()).toEqual(['card.issued', 'card.purchase.captured', 'card.shortfall.recorded']);
  });

  it('a frozen wallet pays nothing: the whole clearing goes to suspense, and still posts', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    await approved(token, 2_000, 'nau_clr0005');
    await db.pool.query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [holder.walletId]);
    const r = receipt(await deliver(await network.clear(token, { authorizationId: 'nau_clr0005', amountCents: 2_000 })));
    expect(r.outcome).toBe('captured');
    expect(await wallet(db, holder.walletId)).toMatchObject({ balance: 10_000, pending: 0 });
    expect(await balanceOf(db, SUSPENSE)).toBe(-2_000);
  });

  it('a second message about one clearing posts nothing: duplicate_clearing, same card transaction', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    await approved(token, 2_000, 'nau_clr0006');
    const first = receipt(
      await deliver(await network.clear(token, { authorizationId: 'nau_clr0006', amountCents: 2_000, clearingId: 'ncl_dupe0001' })),
    );
    const second = receipt(
      await deliver(await network.clear(token, { authorizationId: 'nau_clr0006', amountCents: 2_000, clearingId: 'ncl_dupe0001' })),
    );
    expect(second).toEqual({ outcome: 'duplicate_clearing', cardTransactionId: first.cardTransactionId });
    expect((await wallet(db, holder.walletId)).balance).toBe(8_000);
  });

  it('a clearing for a canceled card still posts — the merchant may clear an open authorization', async () => {
    const holder = await cardholder(db, 10_000);
    const { card, token } = await issued(db, holder);
    await approved(token, 2_000, 'nau_clr0007');
    await withCtx(() => cancelCard(holder.principal, card.id, 'stolen'));
    const r = receipt(await deliver(await network.clear(token, { authorizationId: 'nau_clr0007', amountCents: 2_000 })));
    expect(r.outcome).toBe('captured');
    expect((await wallet(db, holder.walletId)).balance).toBe(8_000);
  });

  it('a clearing for a token we never issued is refused with 422 — never acknowledged and lost', async () => {
    await cardholder(db, 0);
    await expect(
      deliver(await network.clear('ictok_neverissued00001', { authorizationId: null, amountCents: 100 })),
    ).rejects.toMatchObject({ code: 'card_not_found', httpStatus: 422 });
    expect(await countRows(db, 'card_network_events')).toBe(0);
  });
});

describe('refund (§6.5)', () => {
  it('credits the wallet from card_settlement under a refund header', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    await approved(token, 2_000, 'nau_rf0001');
    await deliver(await network.clear(token, { authorizationId: 'nau_rf0001', amountCents: 2_000 }));
    const r = receipt(await deliver(await network.refund(token, { amountCents: 500, authorizationId: 'nau_rf0001' })));
    expect(r.outcome).toBe('refunded');
    expect((await wallet(db, holder.walletId)).balance).toBe(8_500);
    expect(await balanceOf(db, CARD_SETTLEMENT)).toBe(1_500);
    const { rows } = await db.pool.query<{ type: string }>(
      `SELECT t.type FROM card_transactions c JOIN transactions t ON t.id = c.txn_id WHERE c.id = $1`,
      [r.cardTransactionId],
    );
    expect(rows[0]?.type).toBe('refund');
    expect(await outboxTypes()).toContain('card.refund.posted');
  });

  it('a frozen wallet still takes the refund (credits pass a freeze)', async () => {
    const holder = await cardholder(db, 1_000);
    const { token } = await issued(db, holder);
    await db.pool.query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [holder.walletId]);
    await deliver(await network.refund(token, { amountCents: 700 }));
    expect((await wallet(db, holder.walletId)).balance).toBe(1_700);
  });

  it('a closed wallet cannot: the refund waits in suspense and says so', async () => {
    const holder = await cardholder(db, 0);
    const { token } = await issued(db, holder);
    await db.pool.query(`UPDATE accounts SET status = 'closed' WHERE id = $1`, [holder.walletId]);
    const r = receipt(await deliver(await network.refund(token, { amountCents: 700 })));
    expect(r.outcome).toBe('refunded');
    expect(await balanceOf(db, SUSPENSE)).toBe(700);
    expect(await outboxTypes()).toContain('card.refund.unapplied');
  });

  it('the same refund twice posts once', async () => {
    const holder = await cardholder(db, 0);
    const { token } = await issued(db, holder);
    const first = receipt(await deliver(await network.refund(token, { amountCents: 700, refundId: 'nrf_dupe0001' })));
    const second = receipt(await deliver(await network.refund(token, { amountCents: 700, refundId: 'nrf_dupe0001' })));
    expect(second).toEqual({ outcome: 'duplicate_refund', cardTransactionId: first.cardTransactionId });
    expect((await wallet(db, holder.walletId)).balance).toBe(700);
  });
});

describe('expiry (§6.6)', () => {
  it('an authorization the network never cleared expires and releases its hold', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const iau = await approved(token, 2_000, 'nau_exp0001');
    await backdate(iau);
    expect(await withCtx(() => expireCardAuthorizations())).toBe(1);
    expect(await authorizationRow(db, iau)).toMatchObject({ status: 'expired' });
    expect(await wallet(db, holder.walletId)).toMatchObject({ available: 10_000, pending: 0 });
    expect(await outboxTypes()).toContain('card.authorization.expired');
    expect(await withCtx(() => expireCardAuthorizations())).toBe(0); // nothing left to do
  });

  it("02's hold sweeper may release the hold first; the authorization still expires", async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const iau = await approved(token, 2_000, 'nau_exp0002');
    await backdate(iau);
    await withCtx(() =>
      withTransaction(
        async (tx) => {
          for (const id of await claimExpiredHolds(tx)) await releaseHold(tx, id, 'expired');
        },
        { isolation: 'serializable' },
      ),
    );
    expect(await withCtx(() => expireCardAuthorizations())).toBe(1);
    expect(await authorizationRow(db, iau)).toMatchObject({ status: 'expired' });
    expect((await wallet(db, holder.walletId)).available).toBe(10_000);
  });

  it('a clearing that arrives after expiry is a force capture linked to the authorization', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const iau = await approved(token, 2_000, 'nau_exp0003');
    await backdate(iau);
    await withCtx(() => expireCardAuthorizations());
    const r = receipt(await deliver(await network.clear(token, { authorizationId: 'nau_exp0003', amountCents: 2_000 })));
    expect(r.outcome).toBe('force_captured');
    const { rows } = await db.pool.query<{ authorization_id: string }>(
      `SELECT authorization_id FROM card_transactions WHERE id = $1`,
      [r.cardTransactionId],
    );
    expect(rows[0]?.authorization_id).toBe(iau);
    expect((await wallet(db, holder.walletId)).balance).toBe(8_000);
  });

  it('an increment after the reservation lapsed is not an increment: authorization_not_open', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const iau = await approved(token, 2_000, 'nau_exp0004');
    await backdate(iau);
    const r = decision(await deliver(await network.increment(token, 'nau_exp0004', 100)));
    expect(r.reason).toBe('authorization_not_open');
  });
});
