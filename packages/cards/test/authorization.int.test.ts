/**
 * Split 14 §6.2–§6.4, §9 — the real-time decision: approve into a hold, every decline code,
 * redelivery returns the first answer, and concurrency cannot overdraw a wallet or a limit.
 */
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { cancelCard, setCardFrozen, updateSpendingControls } from '../src/cards.ts';
import { IssuingNetworkDriver } from '../src/network-driver.ts';
import {
  authorizationRow,
  blockingRiskGate,
  cardholder,
  countRows,
  decision,
  deliver,
  deliverAsNetwork,
  fund,
  issued,
  pendingHolds,
  setMode,
  throwingRiskGate,
  wallet,
  withCtx,
} from './helpers.ts';

const db = useTestSchema();
const network = new IssuingNetworkDriver();

beforeEach(async () => {
  await setMode(db, 'full');
});

describe('approving an authorization (§6.2)', () => {
  it('places ONE hold for the amount and records an approved authorization', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const r = decision(await deliver(await network.authorize(token, { amountCents: 2_500 })));
    expect(r).toMatchObject({ approved: true, reason: null, amount: 2_500 });

    const w = await wallet(db, holder.walletId);
    expect(w).toMatchObject({ balance: 10_000, available: 7_500 });
    const holds = await pendingHolds(db, holder.walletId);
    expect(holds).toHaveLength(1);
    expect(holds[0]?.amount).toBe(2_500);
    const row = await authorizationRow(db, r.authorizationId as string);
    expect(row).toMatchObject({ status: 'approved', approved: 2_500, captured: 0, holdSeq: 1 });
    expect(row.holdId).toBe(holds[0]?.id);
  });

  it('a redelivery of the same event returns the byte-identical answer and reserves nothing more', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const msg = await network.authorize(token, { amountCents: 1_000 });
    const first = await deliver(msg);
    const again = await deliver(msg);
    expect(again).toEqual(first);
    expect(await pendingHolds(db, holder.walletId)).toHaveLength(1);
    expect(await countRows(db, 'card_authorizations')).toBe(1);
  });

  it('the network re-asking under a NEW event id gets the first answer, not a second hold', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const first = decision(await deliver(await network.authorize(token, { amountCents: 1_000, authorizationId: 'nau_reask0001' })));
    const second = decision(await deliver(await network.authorize(token, { amountCents: 1_000, authorizationId: 'nau_reask0001' })));
    expect(second).toEqual(first);
    expect(await pendingHolds(db, holder.walletId)).toHaveLength(1);
  });
});

describe('every decline code (§6.3)', () => {
  const declineOf = async (r: Promise<unknown>): Promise<string | null> => decision(await (r as ReturnType<typeof deliver>)).reason;

  it('card_not_found — an unknown token is declined and leaves no authorization row', async () => {
    expect(await declineOf(deliver(await network.authorize('ictok_unknowntoken0000', { amountCents: 100 })))).toBe(
      'card_not_found',
    );
    expect(await countRows(db, 'card_authorizations')).toBe(0);
    expect(await countRows(db, 'card_network_events')).toBe(1); // the answer is still recorded
  });

  it('invalid_amount and currency_not_supported', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 0 })))).toBe('invalid_amount');
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 1_000_001 })))).toBe('invalid_amount');
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 100, currency: 'EUR' })))).toBe(
      'currency_not_supported',
    );
  });

  it('card_inactive, card_frozen, card_canceled', async () => {
    const holder = await cardholder(db, 10_000);
    const physical = await issued(db, holder, 'physical');
    expect(await declineOf(deliver(await network.authorize(physical.token, { amountCents: 100 })))).toBe('card_inactive');

    const v = await issued(db, holder);
    await withCtx(() => setCardFrozen(holder.principal, v.card.id, true));
    expect(await declineOf(deliver(await network.authorize(v.token, { amountCents: 100 })))).toBe('card_frozen');
    await withCtx(() => cancelCard(holder.principal, v.card.id, 'lost'));
    expect(await declineOf(deliver(await network.authorize(v.token, { amountCents: 100 })))).toBe('card_canceled');
  });

  it('card_expired', async () => {
    const holder = await cardholder(db, 10_000);
    const { card, token } = await issued(db, holder);
    await db.pool.query(`UPDATE cards SET exp_year = 2020, exp_month = 1 WHERE id = $1`, [card.id]);
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 100 })))).toBe('card_expired');
  });

  it('kyc_not_approved — the gate is re-read inside the transaction', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    await db.pool.query(`UPDATE kyc_profiles SET status = 'suspended' WHERE subject_id = $1`, [holder.userId]);
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 100 })))).toBe('kyc_not_approved');
  });

  it('account_frozen and account_closed — the wallet, not the card', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    await db.pool.query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [holder.walletId]);
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 100 })))).toBe('account_frozen');

    const other = await cardholder(db, 0);
    const c2 = await issued(db, other);
    await db.pool.query(`UPDATE accounts SET status = 'closed' WHERE id = $1`, [other.walletId]);
    expect(await declineOf(deliver(await network.authorize(c2.token, { amountCents: 100 })))).toBe('account_closed');
  });

  it('system_read_only — a decision in degraded mode declines instead of reserving', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    await setMode(db, 'read_only');
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 100 })))).toBe('system_read_only');
    expect(await pendingHolds(db, holder.walletId)).toHaveLength(0);
  });

  it('merchant_category_blocked — user-blocked categories and the program block on cash (6011)', async () => {
    const holder = await cardholder(db, 10_000);
    const { card, token } = await issued(db, holder);
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 100, merchantMcc: '6011' })))).toBe(
      'merchant_category_blocked',
    );
    expect(decision(await deliver(await network.authorize(token, { amountCents: 100, merchantMcc: '7995' }))).approved).toBe(true);
    await withCtx(() => updateSpendingControls(holder.principal, card.id, { blockedCategories: ['gambling'] }));
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 100, merchantMcc: '7995' })))).toBe(
      'merchant_category_blocked',
    );
  });

  it('exceeds_transaction_limit and exceeds_daily_limit', async () => {
    const holder = await cardholder(db, 100_000);
    const { card, token } = await issued(db, holder);
    await withCtx(() =>
      updateSpendingControls(holder.principal, card.id, { perTransactionLimitCents: 5_000, dailyLimitCents: 8_000 }),
    );
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 5_001 })))).toBe('exceeds_transaction_limit');
    expect(decision(await deliver(await network.authorize(token, { amountCents: 5_000 }))).approved).toBe(true);
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 3_001 })))).toBe('exceeds_daily_limit');
    expect(decision(await deliver(await network.authorize(token, { amountCents: 3_000 }))).approved).toBe(true);
  });

  it('a reversed authorization stops counting against the daily limit', async () => {
    const holder = await cardholder(db, 100_000);
    const { card, token } = await issued(db, holder);
    await withCtx(() => updateSpendingControls(holder.principal, card.id, { perTransactionLimitCents: 5_000, dailyLimitCents: 5_000 }));
    const a = decision(await deliver(await network.authorize(token, { amountCents: 5_000, authorizationId: 'nau_daily0001' })));
    expect(a.approved).toBe(true);
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 1 })))).toBe('exceeds_daily_limit');
    await deliver(await network.reverse(token, 'nau_daily0001'));
    expect(decision(await deliver(await network.authorize(token, { amountCents: 5_000 }))).approved).toBe(true);
  });

  it('risk_blocked and risk_unavailable — 06 fails closed', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 100 }), blockingRiskGate))).toBe('risk_blocked');
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 100 }), throwingRiskGate))).toBe(
      'risk_unavailable',
    );
  });

  it('insufficient_funds — available, not balance, decides', async () => {
    const holder = await cardholder(db, 1_000);
    const { token } = await issued(db, holder);
    expect(decision(await deliver(await network.authorize(token, { amountCents: 600 }))).approved).toBe(true);
    expect(await declineOf(deliver(await network.authorize(token, { amountCents: 401 })))).toBe('insufficient_funds');
    expect(decision(await deliver(await network.authorize(token, { amountCents: 400 }))).approved).toBe(true);
  });

  it('a declined request records a declined row that reserves nothing, and a card.authorization.declined event', async () => {
    const holder = await cardholder(db, 100);
    const { token } = await issued(db, holder);
    const r = decision(await deliver(await network.authorize(token, { amountCents: 500 })));
    expect(r).toMatchObject({ approved: false, reason: 'insufficient_funds', amount: 0 });
    const row = await authorizationRow(db, r.authorizationId as string);
    expect(row).toMatchObject({ status: 'declined', declineReason: 'insufficient_funds', approved: 0, holdId: null });
    const { rows } = await db.pool.query<{ payload: { reason: string; userId: string } }>(
      `SELECT payload FROM outbox_events WHERE type = 'card.authorization.declined'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({ reason: 'insufficient_funds', userId: holder.userId });
    // Nothing the declined decision did survived its rollback.
    expect(await pendingHolds(db, holder.walletId)).toHaveLength(0);
    expect(await countRows(db, 'ledger_entries')).toBe(2); // the funding posting only
  });

  it('a redelivered decline is the same decline, even after the cause went away', async () => {
    const holder = await cardholder(db, 100);
    const { token } = await issued(db, holder);
    const msg = await network.authorize(token, { amountCents: 500 });
    const first = await deliver(msg);
    await fund(holder.walletId, 10_000);
    expect(await deliver(msg)).toEqual(first);
  });
});

describe('concurrency (§8 #1–#3)', () => {
  it('N authorizations racing on one wallet: exactly the affordable number approve', { timeout: 60_000 }, async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const messages = await Promise.all(Array.from({ length: 8 }, () => network.authorize(token, { amountCents: 3_000 })));
    const results = (await Promise.all(messages.map((m) => deliverAsNetwork(m)))).map((d) => decision(d.response));
    expect(results.filter((r) => r.approved)).toHaveLength(3);
    expect(results.filter((r) => !r.approved).every((r) => r.reason === 'insufficient_funds')).toBe(true);
    const w = await wallet(db, holder.walletId);
    expect(w.available).toBe(1_000);
    expect(await pendingHolds(db, holder.walletId)).toHaveLength(3);
  });

  it('N authorizations racing past the daily limit on one card: the card lock serializes the sum', { timeout: 60_000 }, async () => {
    const holder = await cardholder(db, 1_000_000);
    const { card, token } = await issued(db, holder);
    await withCtx(() => updateSpendingControls(holder.principal, card.id, { perTransactionLimitCents: 10_000, dailyLimitCents: 25_000 }));
    const messages = await Promise.all(Array.from({ length: 6 }, () => network.authorize(token, { amountCents: 10_000 })));
    const results = (await Promise.all(messages.map((m) => deliverAsNetwork(m)))).map((d) => decision(d.response));
    expect(results.filter((r) => r.approved)).toHaveLength(2);
    expect(results.filter((r) => !r.approved).every((r) => r.reason === 'exceeds_daily_limit')).toBe(true);
  });

  it('the same event delivered concurrently: one decision, one hold, identical answers', { timeout: 60_000 }, async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const msg = await network.authorize(token, { amountCents: 2_000 });
    const answers = (await Promise.all(Array.from({ length: 5 }, () => deliverAsNetwork(msg)))).map((d) => d.response);
    for (const a of answers) expect(a).toEqual(answers[0]);
    expect(await pendingHolds(db, holder.walletId)).toHaveLength(1);
    expect(await countRows(db, 'card_authorizations')).toBe(1);
  });
});
