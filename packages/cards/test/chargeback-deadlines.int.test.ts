/**
 * Split 16 §6.2 deadlines — the representment window closes a filed dispute as lost; the
 * filing deadline warns once and reports a miss once, never transitioning (§3.3 markers).
 */
import { sweepDisputeDeadlines } from '@app/support-ops';
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { requestChargeback } from '../src/chargebacks.ts';
import { agent, cardholderDispute, chargebackDeps, disputeRow, events, purchase } from './chargeback-helpers.ts';
import { cardholder, issued, setMode, withCtx } from './helpers.ts';

const db = useTestSchema();

beforeEach(async () => {
  await setMode(db, 'full');
});

async function opened(amount = 2_000) {
  const holder = await cardholder(db, 10_000);
  const { token } = await issued(db, holder);
  const p = await purchase(db, token, amount);
  const dispute = await cardholderDispute(holder, p.refId);
  return { holder, p, dispute };
}

const moveDeadline = (disputeId: string, interval: string) =>
  db.pool.query(`UPDATE disputes SET respond_by_at = now() + $2::interval WHERE id = $1`, [disputeId, interval]);

const eventsFor = async (type: string, disputeId: string) =>
  (await events(db, type)).filter((e) => e.disputeId === disputeId);

describe('the representment window', () => {
  it('closes a fully charged-back dispute as lost/reversed_full, once across ticks', async () => {
    const { dispute } = await opened();
    await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, chargebackDeps()));
    await moveDeadline(dispute.id, '-1 minute');
    for (let i = 0; i < 3; i += 1) await withCtx(() => sweepDisputeDeadlines());
    expect(await disputeRow(db, dispute.id)).toMatchObject({ status: 'closed', resolution: 'reversed_full' });
    const { rows } = await db.pool.query(
      `SELECT 1 FROM dispute_transitions WHERE dispute_id = $1 AND to_status = 'lost'`,
      [dispute.id],
    );
    expect(rows).toHaveLength(1);
  });

  it('a partial chargeback closes as reversed_partial', async () => {
    const { dispute } = await opened(2_000);
    await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'incorrect_amount', amountCents: 500 }, chargebackDeps()));
    await moveDeadline(dispute.id, '-1 minute');
    await withCtx(() => sweepDisputeDeadlines());
    expect(await disputeRow(db, dispute.id)).toMatchObject({ status: 'closed', resolution: 'reversed_partial' });
  });
});

describe('the filing deadline', () => {
  it('warns once, seven days ahead, across ticks', async () => {
    const { dispute } = await opened();
    await moveDeadline(dispute.id, '5 days');
    for (let i = 0; i < 3; i += 1) await withCtx(() => sweepDisputeDeadlines());
    expect(await eventsFor('dispute.deadline_approaching', dispute.id)).toHaveLength(1);
    expect((await disputeRow(db, dispute.id)).status).toBe('open');
  });

  it('does not warn earlier than seven days ahead', async () => {
    const { dispute } = await opened();
    await moveDeadline(dispute.id, '10 days');
    await withCtx(() => sweepDisputeDeadlines());
    expect(await eventsFor('dispute.deadline_approaching', dispute.id)).toHaveLength(0);
  });

  it('reports window_missed once at the deadline and transitions nothing; filing is then refused', async () => {
    const { holder, p, dispute } = await opened();
    await moveDeadline(dispute.id, '-1 minute');
    for (let i = 0; i < 3; i += 1) await withCtx(() => sweepDisputeDeadlines());
    expect(await eventsFor('card.issuer_chargeback.window_missed', dispute.id)).toEqual([
      { disputeId: dispute.id, userId: holder.userId, captureTxnId: p.captureId },
    ]);
    expect((await disputeRow(db, dispute.id)).status).toBe('open');
    await expect(
      withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, chargebackDeps())),
    ).rejects.toMatchObject({ code: 'chargeback_window_expired' });
  });

  it('is not missed while an approved request is still being filed', async () => {
    const { dispute } = await opened();
    const deps = chargebackDeps();
    deps.processor.scriptChargebacks({ outcome: 'unavailable' });
    await expect(withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps))).rejects.toMatchObject({
      code: 'card_processor_unavailable',
    });
    await moveDeadline(dispute.id, '-1 minute');
    await withCtx(() => sweepDisputeDeadlines());
    expect(await eventsFor('card.issuer_chargeback.window_missed', dispute.id)).toHaveLength(0);
  });
});

describe('§6.8 degraded mode', () => {
  it('deadline transitions and notices still run in read-only mode, since they write no ledger legs', async () => {
    const closing = await opened();
    await withCtx(() => requestChargeback(agent(), closing.dispute.id, { reason: 'fraud' }, chargebackDeps()));
    await moveDeadline(closing.dispute.id, '-1 minute');
    const warned = await opened();
    await moveDeadline(warned.dispute.id, '5 days');

    await setMode(db, 'read_only');
    await withCtx(() => sweepDisputeDeadlines());
    await setMode(db, 'full');
    expect(await disputeRow(db, closing.dispute.id)).toMatchObject({ status: 'closed', resolution: 'reversed_full' });
    expect(await eventsFor('dispute.deadline_approaching', warned.dispute.id)).toHaveLength(1);
  });
});
