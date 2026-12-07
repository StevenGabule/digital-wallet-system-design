/**
 * Split 16 §6.5 — the merchant's representment on 14's webhook: 14's clearing debit, the
 * dispute's resolution by amount, and every row of §6.5's table.
 */
import { getCorrectionHistory, sweepDisputeDeadlines } from '@app/support-ops';
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { requestChargeback, sweepChargebacks } from '../src/chargebacks.ts';
import { CARD_SETTLEMENT, SUSPENSE } from '../src/movements.ts';
import {
  agent,
  cardholderDispute,
  chargebackDeps,
  chargebackRow,
  disputeRow,
  events,
  legsOf,
  network,
  purchase,
  sortLegs,
} from './chargeback-helpers.ts';
import { type Cardholder, cardholder, deliver, issued, receipt, setMode, wallet, withCtx } from './helpers.ts';

const db = useTestSchema();

beforeEach(async () => {
  await setMode(db, 'full');
});

interface Filed {
  holder: Cardholder;
  token: string;
  disputeId: string;
  chargebackId: string;
  caseId: string;
  captureNetworkId: string;
  captureRefId: string;
}

async function filed(balance: number, amount: number, chargeCents?: number): Promise<Filed> {
  const holder = await cardholder(db, balance);
  const { token } = await issued(db, holder);
  const p = await purchase(db, token, amount);
  const dispute = await cardholderDispute(holder, p.refId);
  const cb = await withCtx(() =>
    requestChargeback(
      agent(),
      dispute.id,
      { reason: 'fraud', ...(chargeCents !== undefined ? { amountCents: chargeCents } : {}) },
      chargebackDeps(),
    ),
  );
  expect(cb.status).toBe('filed');
  return {
    holder,
    token,
    disputeId: dispute.id,
    chargebackId: cb.id,
    caseId: cb.networkCaseId as string,
    captureNetworkId: p.networkTxnId,
    captureRefId: p.refId,
  };
}

const represent = (f: Filed, amountCents: number, networkTxnId?: string) =>
  network.representChargeback(f.token, {
    networkCaseId: f.caseId,
    disputedNetworkTxnId: f.captureNetworkId,
    amountCents,
    ...(networkTxnId !== undefined ? { networkTxnId } : {}),
  });

describe('§6.5 the representment posting', () => {
  it('a full representment is won/network_reversed, posted exactly as 14 posts a clearing', async () => {
    const f = await filed(10_000, 2_000);
    const r = receipt(await deliver(await represent(f, 2_000)));
    expect(r.outcome).toBe('represented');
    expect(await legsOf(db, r.cardTransactionId as string)).toEqual(
      sortLegs([
        [f.holder.walletId, 'debit', 2_000],
        [CARD_SETTLEMENT, 'credit', 2_000],
      ]),
    );
    expect(await chargebackRow(db, f.chargebackId)).toMatchObject({
      status: 'represented',
      representment_card_txn_id: r.cardTransactionId,
    });
    expect(await disputeRow(db, f.disputeId)).toMatchObject({ status: 'closed', resolution: 'network_reversed' });
    expect(await events(db, 'card.issuer_chargeback.represented')).toEqual([
      expect.objectContaining({ chargebackId: f.chargebackId, amountCents: 2_000, late: false, exceedsChargeback: false }),
    ]);
    expect(await events(db, 'dispute.resolved')).toEqual([
      expect.objectContaining({ disputeId: f.disputeId, resolution: 'network_reversed', amountReversedCents: 0 }),
    ]);
    const { rows } = await db.pool.query(`SELECT type::text AS type FROM transactions WHERE id = (
      SELECT txn_id FROM card_transactions WHERE id = $1)`, [r.cardTransactionId]);
    expect(rows).toEqual([{ type: 'card_representment' }]);
    // The purchase event stays with the purchase (review P1): a representment is not one.
    expect(await events(db, 'card.purchase.captured')).toHaveLength(1);
  });

  it('a partial representment is lost/reversed_partial; the cardholder keeps A − R', async () => {
    const f = await filed(10_000, 2_000);
    receipt(await deliver(await represent(f, 500)));
    expect(await disputeRow(db, f.disputeId)).toMatchObject({ status: 'closed', resolution: 'reversed_partial' });
    expect(await events(db, 'dispute.resolved')).toEqual([
      expect.objectContaining({ resolution: 'reversed_partial', amountReversedCents: 1_500 }),
    ]);
  });

  it('a shortfall goes to suspense with 14 shortfall event; a frozen wallet sends it all there', async () => {
    const f = await filed(2_000, 2_000);
    // The cardholder spent the chargeback credit: the wallet holds nothing to take back.
    expect((await wallet(db, f.holder.walletId)).balance).toBe(2_000);
    await db.pool.query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [f.holder.walletId]);
    const r = receipt(await deliver(await represent(f, 2_000)));
    expect(await legsOf(db, r.cardTransactionId as string)).toEqual(
      sortLegs([
        [SUSPENSE, 'debit', 2_000],
        [CARD_SETTLEMENT, 'credit', 2_000],
      ]),
    );
    expect(await events(db, 'card.shortfall.recorded')).toEqual([expect.objectContaining({ amountCents: 2_000 })]);
  });

  it('R > A: card_settlement takes all of R, the wallet at most A, suspense the excess; flagged', async () => {
    const f = await filed(10_000, 2_000, 1_000);
    const r = receipt(await deliver(await represent(f, 1_500)));
    // The wallet could cover all 1,500, but it never repays more than the 1,000 it got back.
    expect(await legsOf(db, r.cardTransactionId as string)).toEqual(
      sortLegs([
        [f.holder.walletId, 'debit', 1_000],
        [SUSPENSE, 'debit', 500],
        [CARD_SETTLEMENT, 'credit', 1_500],
      ]),
    );
    expect(await events(db, 'card.issuer_chargeback.represented')).toEqual([
      expect.objectContaining({ amountCents: 1_500, suspenseCents: 500, exceedsChargeback: true, excessCents: 500 }),
    ]);
    expect(await events(db, 'card.shortfall.recorded')).toEqual([expect.objectContaining({ amountCents: 500 })]);
    expect(await disputeRow(db, f.disputeId)).toMatchObject({ resolution: 'network_reversed' });
  });

  it('R ≤ A is unchanged by the cap: the wallet pays all of R it can', async () => {
    const f = await filed(10_000, 2_000, 1_000);
    const r = receipt(await deliver(await represent(f, 1_000)));
    expect(await legsOf(db, r.cardTransactionId as string)).toEqual(
      sortLegs([
        [f.holder.walletId, 'debit', 1_000],
        [CARD_SETTLEMENT, 'credit', 1_000],
      ]),
    );
    expect(await events(db, 'card.issuer_chargeback.represented')).toEqual([
      expect.objectContaining({ exceedsChargeback: false, excessCents: 0 }),
    ]);
  });
});

describe("M9's correction timeline (review P4)", () => {
  it('a charged-back purchase lists its chargeback, then its representment, with the dispute', async () => {
    const f = await filed(10_000, 2_000);
    const r = receipt(await deliver(await represent(f, 500)));
    const history = await withCtx(() => getCorrectionHistory(f.captureRefId));
    expect(history.map((h) => ({ shape: h.shape, amountCents: h.amountCents, reasonCode: h.reasonCode, disputeId: h.disputeId })))
      .toEqual([
        { shape: 'chargeback', amountCents: 2_000, reasonCode: 'fraud', disputeId: f.disputeId },
        { shape: 'representment', amountCents: 500, reasonCode: 'fraud', disputeId: f.disputeId },
      ]);
    const { rows } = await db.pool.query<{ ref_id: string }>(`SELECT ref_id FROM card_transactions WHERE id = $1`, [
      r.cardTransactionId,
    ]);
    expect(history[1]?.reversalRefId).toBe(rows[0]?.ref_id);
  });
});

describe('§6.5 the table', () => {
  it('a duplicate posts nothing: by event id, and by network id under a new event', async () => {
    const f = await filed(10_000, 2_000);
    const signed = await represent(f, 2_000, 'nrp_dup00000000000001');
    const first = receipt(await deliver(signed));
    expect(receipt(await deliver(signed))).toEqual(first);
    const again = receipt(await deliver(await represent(f, 2_000, 'nrp_dup00000000000001')));
    expect(again).toEqual({ outcome: 'duplicate_representment', cardTransactionId: first.cardTransactionId });
    const second = receipt(await deliver(await represent(f, 2_000)));
    expect(second).toEqual({ outcome: 'duplicate_representment', cardTransactionId: first.cardTransactionId });
    const { rows } = await db.pool.query(`SELECT 1 FROM card_transactions WHERE kind = 'representment'`);
    expect(rows).toHaveLength(1);
  });

  it('an unknown case is acknowledged as ignored', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 1_000);
    const r = receipt(
      await deliver(
        await network.representChargeback(token, {
          networkCaseId: 'cbcase_nosuchcase',
          disputedNetworkTxnId: p.networkTxnId,
          amountCents: 1_000,
        }),
      ),
    );
    expect(r).toEqual({ outcome: 'ignored', cardTransactionId: null });
  });

  it('arriving while the filing is in progress is 503; the redelivery posts after the re-drive', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 1_000);
    const dispute = await cardholderDispute(holder, p.refId);
    const deps = chargebackDeps();
    deps.processor.scriptChargebacks({ outcome: 'accept_then_timeout' });
    await expect(withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps))).rejects.toMatchObject({
      code: 'card_processor_unavailable',
    });
    const { rows } = await db.pool.query<{ id: string }>(`SELECT id FROM card_chargebacks WHERE dispute_id = $1`, [dispute.id]);
    const answer = deps.processor.chargebackAnswer(rows[0]?.id as string);
    if (answer === undefined || !answer.accepted) throw new Error('the processor should hold an acceptance');
    const signed = await network.representChargeback(token, {
      networkCaseId: answer.networkCaseId,
      disputedNetworkTxnId: p.networkTxnId,
      amountCents: 1_000,
    });
    await expect(deliver(signed)).rejects.toMatchObject({ code: 'chargeback_filing_in_progress', httpStatus: 503 });
    await withCtx(() => sweepChargebacks(new Date(Date.now() + 120_000), deps));
    expect(receipt(await deliver(signed)).outcome).toBe('represented');
  });

  it('late, after the sweeper resolved the dispute, it still posts, flagged late; the dispute stays closed', async () => {
    const f = await filed(10_000, 2_000);
    await db.pool.query(`UPDATE disputes SET respond_by_at = now() - interval '1 minute' WHERE id = $1`, [f.disputeId]);
    await withCtx(() => sweepDisputeDeadlines());
    expect(await disputeRow(db, f.disputeId)).toMatchObject({ status: 'closed', resolution: 'reversed_full' });
    const r = receipt(await deliver(await represent(f, 2_000)));
    expect(r.outcome).toBe('represented');
    expect(await disputeRow(db, f.disputeId)).toMatchObject({ status: 'closed', resolution: 'reversed_full' });
    expect(await events(db, 'card.issuer_chargeback.represented')).toEqual([expect.objectContaining({ late: true })]);
  });

  it('read-only defers a representment that would post (503), but still answers a duplicate', async () => {
    const f = await filed(10_000, 2_000);
    const firstSigned = await represent(f, 2_000);
    await setMode(db, 'read_only');
    await expect(deliver(firstSigned)).rejects.toMatchObject({ code: 'system_read_only', httpStatus: 503 });
    await setMode(db, 'full');
    const posted = receipt(await deliver(firstSigned));
    expect(posted.outcome).toBe('represented');
    await setMode(db, 'read_only');
    const dup = receipt(await deliver(await represent(f, 2_000)));
    expect(dup.outcome).toBe('duplicate_representment');
    await setMode(db, 'full');
  });
});
