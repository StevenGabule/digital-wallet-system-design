/**
 * Split 16 plan D18 — what 09 makes of a chargeback and a representment, driven from REAL outbox
 * rows through 09's real enrichment, projection and recipient code. Each row is the wallet's own leg
 * only (14's rule): what the cardholder got back, and what the merchant's representment took.
 */
import { enrichEvents, INDEXED_TYPES, NOTIFIED_TYPES, projectEvent, type RawIndexableEvent } from '@app/history';
import { recipientsFor } from '@app/notifications';
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { requestChargeback } from '../src/chargebacks.ts';
import { agent, cardholderDispute, chargebackDeps, network, purchase } from './chargeback-helpers.ts';
import { cardholder, deliver, issued, setMode, withCtx } from './helpers.ts';

const db = useTestSchema();

beforeEach(async () => {
  await setMode(db, 'full');
});

type OutboxEvent = RawIndexableEvent & { aggregateId: string };

async function outboxEvents(type: string): Promise<OutboxEvent[]> {
  const { rows } = await db.pool.query<{
    event_id: string;
    seq: string;
    type: string;
    aggregate_id: string;
    payload: Record<string, unknown>;
    created_at: Date;
  }>(
    `SELECT event_id, seq::text AS seq, type, aggregate_id, payload, created_at
       FROM outbox_events WHERE type = $1 ORDER BY seq`,
    [type],
  );
  return rows.map((r) => ({
    eventId: r.event_id,
    eventSeq: Number(r.seq),
    type: r.type,
    occurredAt: r.created_at.toISOString(),
    payload: r.payload,
    aggregateId: r.aggregate_id,
  }));
}

async function latest(type: string): Promise<OutboxEvent> {
  const e = (await outboxEvents(type)).at(-1);
  if (e === undefined) throw new Error(`no ${type} event`);
  return e;
}

async function docsFor(type: string): Promise<ReturnType<typeof projectEvent>> {
  const e = await latest(type);
  const normalized = (await enrichEvents([e])).get(e.eventId);
  if (normalized == null) throw new Error(`${type} did not enrich`);
  return projectEvent(normalized, new Date().toISOString());
}

/** A purchase at `merchant`, disputed and charged back for `chargeCents` (all of it by default). */
async function chargedBack(
  balance: number,
  amountCents: number,
  opts: { forced?: boolean; chargeCents?: number } = {},
): Promise<{ token: string; caseId: string; captureNetworkId: string; userId: string; walletId: string }> {
  const holder = await cardholder(db, balance);
  const { token } = await issued(db, holder);
  const p = await purchase(db, token, amountCents, { merchantName: 'NIGHT MARKET', ...(opts.forced ? { forced: true } : {}) });
  const dispute = await cardholderDispute(holder, p.refId);
  const cb = await withCtx(() =>
    requestChargeback(
      agent(),
      dispute.id,
      { reason: 'fraud', ...(opts.chargeCents !== undefined ? { amountCents: opts.chargeCents } : {}) },
      chargebackDeps(),
    ),
  );
  expect(cb.status).toBe('filed');
  return { token, caseId: cb.networkCaseId as string, captureNetworkId: p.networkTxnId, userId: holder.userId, walletId: holder.walletId };
}

describe('the read side of a chargeback (plan D18)', () => {
  it('09 indexes and notifies both postings', () => {
    expect(INDEXED_TYPES).toEqual(
      expect.arrayContaining(['card.issuer_chargeback.filed', 'card.issuer_chargeback.represented']),
    );
    expect(NOTIFIED_TYPES).toEqual(
      expect.arrayContaining(['card.issuer_chargeback.filed', 'card.issuer_chargeback.represented']),
    );
  });

  it('a chargeback is ONE in-row for what the wallet got back, named for the merchant', async () => {
    const c = await chargedBack(10_000, 2_500);
    const docs = await docsFor('card.issuer_chargeback.filed');
    expect(docs).toHaveLength(1);
    expect(docs[0]?.body).toMatchObject({
      wallet_id: c.walletId,
      user_id: c.userId,
      type: 'card_chargeback',
      direction: 'in',
      amount_cents: 2_500,
      counterparty: { kind: 'card', id: 'card', display_name: 'NIGHT MARKET' },
    });
  });

  it('a representment is ONE out-row, and never a second purchase (review P1)', async () => {
    const c = await chargedBack(10_000, 2_500);
    await deliver(
      await network.representChargeback(c.token, {
        networkCaseId: c.caseId,
        disputedNetworkTxnId: c.captureNetworkId,
        amountCents: 1_000,
      }),
    );
    const docs = await docsFor('card.issuer_chargeback.represented');
    expect(docs).toHaveLength(1);
    expect(docs[0]?.body).toMatchObject({
      wallet_id: c.walletId,
      type: 'card_representment',
      direction: 'out',
      amount_cents: -1_000,
      counterparty: { kind: 'card', id: 'card', display_name: 'NIGHT MARKET' },
    });
    // 14's purchase event left the shared debit: one clearing, one purchase event.
    expect(await outboxEvents('card.purchase.captured')).toHaveLength(1);
  });

  it('a chargeback that only cancels what suspense fronted leaves the user no history row', async () => {
    await chargedBack(0, 3_000, { forced: true });
    expect(await docsFor('card.issuer_chargeback.filed')).toEqual([]);
  });

  it('the cardholder is told about both answers — ids and cents in data, nothing else', async () => {
    const c = await chargedBack(10_000, 2_500);
    await deliver(
      await network.representChargeback(c.token, {
        networkCaseId: c.caseId,
        disputedNetworkTxnId: c.captureNetworkId,
        amountCents: 2_500,
      }),
    );
    const credited = recipientsFor(await latest('card.issuer_chargeback.filed'));
    expect(credited).toEqual([
      expect.objectContaining({ userId: c.userId, kind: 'card_chargeback_credited', body: expect.stringContaining('$25.00') }),
    ]);
    const represented = recipientsFor(await latest('card.issuer_chargeback.represented'));
    expect(represented).toEqual([expect.objectContaining({ userId: c.userId, kind: 'card_chargeback_represented' })]);
    for (const r of [...credited, ...represented]) {
      expect(Object.keys(r.data).sort()).toEqual(['amountCents', 'chargebackId', 'disputeId', 'txnId']);
      expect(JSON.stringify(r.data)).not.toMatch(/NIGHT|ictok_|cbcase_/);
    }
  });
});
