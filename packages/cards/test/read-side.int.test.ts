/**
 * Split 14 plan D9 — what 09 makes of card movements, driven from REAL outbox rows through
 * 09's real enrichment, projection and recipient code. The claim under test: a card purchase's
 * ref carries only its settled legs, so 09's ref-family sum shows the wallet exactly what it
 * paid — never the hold that preceded it.
 */
import { enrichEvents, INDEXED_TYPES, NOTIFIED_TYPES, projectEvent, type RawIndexableEvent } from '@app/history';
import { recipientsFor } from '@app/notifications';
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { IssuingNetworkDriver } from '../src/network-driver.ts';
import { cardholder, deliver, issued, setMode } from './helpers.ts';

const db = useTestSchema();
const network = new IssuingNetworkDriver();

beforeEach(async () => {
  await setMode(db, 'full');
});

async function outboxEvent(type: string): Promise<RawIndexableEvent & { aggregateId: string }> {
  const { rows } = await db.pool.query<{
    event_id: string;
    seq: string;
    type: string;
    aggregate_id: string;
    payload: Record<string, unknown>;
    created_at: Date;
  }>(
    `SELECT event_id, seq::text AS seq, type, aggregate_id, payload, created_at
       FROM outbox_events WHERE type = $1 ORDER BY seq DESC LIMIT 1`,
    [type],
  );
  const r = rows[0];
  if (r === undefined) throw new Error(`no ${type} event`);
  return {
    eventId: r.event_id,
    eventSeq: Number(r.seq),
    type: r.type,
    occurredAt: r.created_at.toISOString(),
    payload: r.payload,
    aggregateId: r.aggregate_id,
  };
}

async function docsFor(type: string): Promise<ReturnType<typeof projectEvent>> {
  const e = await outboxEvent(type);
  const normalized = (await enrichEvents([e])).get(e.eventId);
  if (normalized == null) throw new Error(`${type} did not enrich`);
  return projectEvent(normalized, new Date().toISOString());
}

describe('the read side of a card movement (plan D9)', () => {
  it('09 indexes posted movements and notifies decisions and refunds', () => {
    expect(INDEXED_TYPES).toEqual(expect.arrayContaining(['card.purchase.captured', 'card.refund.posted']));
    expect(INDEXED_TYPES).not.toContain('card.authorization.approved'); // pending ≠ history
    expect(NOTIFIED_TYPES).toEqual(
      expect.arrayContaining(['card.authorization.approved', 'card.authorization.declined', 'card.refund.posted']),
    );
  });

  it('a cleared purchase is ONE out-row for exactly what the wallet paid, named for the merchant', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    await deliver(await network.authorize(token, { amountCents: 2_000, authorizationId: 'nau_rs0001', merchantName: 'TACO TRUCK' }));
    await deliver(await network.clear(token, { authorizationId: 'nau_rs0001', amountCents: 2_350, merchantName: 'TACO TRUCK' }));
    const docs = await docsFor('card.purchase.captured');
    expect(docs).toHaveLength(1);
    expect(docs[0]?.body).toMatchObject({
      wallet_id: holder.walletId,
      user_id: holder.userId,
      type: 'card_purchase',
      direction: 'out',
      amount_cents: -2_350,
      counterparty: { kind: 'card', id: 'card', display_name: 'TACO TRUCK' },
      note: 'TACO TRUCK',
    });
  });

  it('with a shortfall the row shows the wallet share only; suspense is never a party', async () => {
    const holder = await cardholder(db, 1_000);
    const { token } = await issued(db, holder);
    await deliver(await network.clear(token, { authorizationId: null, amountCents: 3_000 }));
    const docs = await docsFor('card.purchase.captured');
    expect(docs.map((d) => d.body.amount_cents)).toEqual([-1_000]);
  });

  it('a clearing a frozen wallet could not pay leaves the user no history row (suspense holds it)', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    await db.pool.query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [holder.walletId]);
    await deliver(await network.clear(token, { authorizationId: null, amountCents: 3_000 }));
    expect(await docsFor('card.purchase.captured')).toEqual([]);
  });

  it('a refund is an in-row of the plain refund type', async () => {
    const holder = await cardholder(db, 0);
    const { token } = await issued(db, holder);
    await deliver(await network.refund(token, { amountCents: 500, merchantName: 'TACO TRUCK' }));
    const docs = await docsFor('card.refund.posted');
    expect(docs).toHaveLength(1);
    expect(docs[0]?.body).toMatchObject({ type: 'refund', direction: 'in', amount_cents: 500, note: 'TACO TRUCK' });
  });

  it('the cardholder is told about approvals, declines and refunds — ids and cents in data, nothing else', async () => {
    const holder = await cardholder(db, 1_000);
    const { token } = await issued(db, holder);
    await deliver(await network.authorize(token, { amountCents: 400, merchantName: 'CORNER STORE' }));
    await deliver(await network.authorize(token, { amountCents: 5_000, merchantName: 'CORNER STORE' }));
    await deliver(await network.refund(token, { amountCents: 250, merchantName: 'CORNER STORE' }));

    const approved = recipientsFor(await outboxEvent('card.authorization.approved'));
    expect(approved).toEqual([
      expect.objectContaining({ userId: holder.userId, kind: 'card_authorized', title: '$4.00 at CORNER STORE' }),
    ]);
    const declined = recipientsFor(await outboxEvent('card.authorization.declined'));
    expect(declined).toEqual([
      expect.objectContaining({
        kind: 'card_declined',
        title: 'Card declined: $50.00 at CORNER STORE',
        body: 'Not enough money in your wallet.',
      }),
    ]);
    const refunded = recipientsFor(await outboxEvent('card.refund.posted'));
    expect(refunded).toEqual([expect.objectContaining({ kind: 'refund_received', body: 'Card refund from CORNER STORE' })]);
    for (const r of [...approved, ...declined, ...refunded]) {
      expect(Object.keys(r.data).sort()).toEqual(expect.arrayContaining(['amountCents', 'cardId']));
      expect(JSON.stringify(r.data)).not.toMatch(/CORNER|ictok_/);
    }
  });
});
