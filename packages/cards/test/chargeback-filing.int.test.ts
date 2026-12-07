/**
 * Split 16 §6.3/§6.4 — requesting, approving and filing an issuer chargeback: four-eyes, the
 * processor's answers, the cap net of linked refunds, the re-drive, and the exact legs.
 */
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  approveChargeback,
  rejectChargeback,
  requestChargeback,
  sweepChargebacks,
} from '../src/chargebacks.ts';
import { CARD_SETTLEMENT, SUSPENSE } from '../src/movements.ts';
import {
  agent,
  auditAfter,
  cardholderDispute,
  chargebackDeps,
  chargebackRow,
  disputeRow,
  events,
  legsOf,
  purchase,
  refund,
  sortLegs,
} from './chargeback-helpers.ts';
import { balanceOf, cardholder, issued, setMode, wallet, withCtx } from './helpers.ts';

const db = useTestSchema();
const THRESHOLD = 50_000;

beforeEach(async () => {
  await setMode(db, 'full');
});

const codeOf = async (p: Promise<unknown>): Promise<{ code: string; details?: unknown }> => {
  try {
    await p;
  } catch (e) {
    const err = e as { code?: string; details?: unknown };
    return { code: err.code ?? String(e), details: err.details };
  }
  return { code: 'no error' };
};

async function disputed(balance: number, amount: number, opts: { forced?: boolean } = {}) {
  const holder = await cardholder(db, balance);
  const { token } = await issued(db, holder);
  const p = await purchase(db, token, amount, opts);
  const dispute = await cardholderDispute(holder, p.refId);
  return { holder, token, p, dispute };
}

describe('§6.3 below and above the four-eyes threshold', () => {
  it('below the threshold it files at once: S = 0 credits the wallet the whole amount', async () => {
    const { holder, p, dispute } = await disputed(10_000, 2_500);
    const deps = chargebackDeps();
    const before = await wallet(db, holder.walletId);
    const cb = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps));
    expect(cb).toMatchObject({ status: 'filed', amountCents: 2_500, requiresApproval: false });
    expect(cb.networkCaseId).toMatch(/^cbcase_[a-z]+$/);

    const row = await chargebackRow(db, cb.id);
    expect(await legsOf(db, row.chargeback_card_txn_id as string)).toEqual(sortLegs([
      [CARD_SETTLEMENT, 'debit', 2_500],
      [holder.walletId, 'credit', 2_500],
    ]));
    expect((await wallet(db, holder.walletId)).balance).toBe(before.balance + 2_500);

    const d = await disputeRow(db, dispute.id);
    expect(d).toMatchObject({ status: 'evidence_submitted', network_case_id: cb.networkCaseId });
    expect(d.respond_by_at?.getTime()).toBe((row.respond_by_at as Date).getTime());
    expect(await events(db, 'card.issuer_chargeback.filed')).toEqual([
      expect.objectContaining({ chargebackId: cb.id, disputeId: dispute.id, amountCents: 2_500, walletCents: 2_500, suspenseCents: 0 }),
    ]);
    expect(await auditAfter(db, 'card_chargeback.request', cb.id)).toMatchObject({ refundedCents: 0, chargeableCents: 2_500 });
    expect(deps.processor.fileChargebackCalls).toHaveLength(1);
    expect(deps.processor.fileChargebackCalls[0]).toMatchObject({ disputedNetworkTxnId: p.networkTxnId, amountCents: 2_500 });
  });

  it('at the threshold it waits; self-approval is 403; a second agent files', async () => {
    const { dispute } = await disputed(THRESHOLD + 1_000, THRESHOLD);
    const deps = chargebackDeps();
    const requester = agent();
    const cb = await withCtx(() => requestChargeback(requester, dispute.id, { reason: 'not_received' }, deps));
    expect(cb).toMatchObject({ status: 'pending_approval', requiresApproval: true });
    expect(deps.processor.fileChargebackCalls).toHaveLength(0);

    expect((await codeOf(withCtx(() => approveChargeback(requester, cb.id, deps)))).code).toBe('self_approval_forbidden');
    const filed = await withCtx(() => approveChargeback(agent(), cb.id, deps));
    expect(filed.status).toBe('filed');
    expect(await chargebackRow(db, cb.id)).toMatchObject({ status: 'filed', requires_approval: true });
    expect((await chargebackRow(db, cb.id)).approved_by_agent_id).toMatch(/^agt_/);
  });
});

describe('§6.3 the processor answers', () => {
  it('a network decline posts nothing and leaves the dispute under review; a new request then files', async () => {
    const { dispute } = await disputed(10_000, 2_000);
    const deps = chargebackDeps();
    deps.processor.scriptChargebacks({ outcome: 'decline', declineReason: 'missing_evidence' });
    const settlementBefore = await balanceOf(db, CARD_SETTLEMENT);
    const declined = await codeOf(withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps)));
    expect(declined).toMatchObject({ code: 'chargeback_declined', details: { declineReason: 'missing_evidence' } });
    expect(await balanceOf(db, CARD_SETTLEMENT)).toBe(settlementBefore);
    expect((await disputeRow(db, dispute.id)).status).toBe('under_review');
    expect(await events(db, 'card.issuer_chargeback.declined')).toHaveLength(1);

    const again = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'not_received' }, deps));
    expect(again.status).toBe('filed');
  });

  it('processor unavailable is 503 and leaves the row approved; the tick files it exactly once', async () => {
    const { dispute } = await disputed(10_000, 2_000);
    const deps = chargebackDeps();
    deps.processor.scriptChargebacks({ outcome: 'unavailable' });
    expect((await codeOf(withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps)))).code).toBe(
      'card_processor_unavailable',
    );
    const { rows } = await db.pool.query<{ id: string; status: string }>(
      `SELECT id, status FROM card_chargebacks WHERE dispute_id = $1`,
      [dispute.id],
    );
    expect(rows).toEqual([expect.objectContaining({ status: 'approved' })]);

    const later = new Date(Date.now() + 120_000);
    expect(await withCtx(() => sweepChargebacks(later, deps))).toMatchObject({ redriven: 1 });
    expect(await withCtx(() => sweepChargebacks(later, deps))).toMatchObject({ redriven: 0 });
    expect(await chargebackRow(db, rows[0]?.id as string)).toMatchObject({ status: 'filed' });
    expect(await events(db, 'card.issuer_chargeback.filed')).toHaveLength(1);
  });

  it('an acceptance whose answer never arrived is re-driven to the same case, posted once', async () => {
    const { dispute } = await disputed(10_000, 2_000);
    const deps = chargebackDeps();
    deps.processor.scriptChargebacks({ outcome: 'accept_then_timeout' });
    expect((await codeOf(withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps)))).code).toBe(
      'card_processor_unavailable',
    );
    await withCtx(() => sweepChargebacks(new Date(Date.now() + 120_000), deps));
    const { rows } = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM card_transactions WHERE kind = 'chargeback'`,
    );
    expect(Number(rows[0]?.n)).toBe(1);
    expect(deps.processor.filedChargebackIds()).toHaveLength(1);
  });

  it('a PAN-shaped processor answer is refused: nothing is stored, the row stays approved', async () => {
    const { dispute } = await disputed(10_000, 2_000);
    const deps = chargebackDeps();
    deps.processor.scriptChargebacks({ outcome: 'accept', answer: { networkCaseId: 'case_4111111111111111' } });
    expect((await codeOf(withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps)))).code).toBe(
      'card_processor_unavailable',
    );
    const { rows } = await db.pool.query(`SELECT status, network_case_id FROM card_chargebacks WHERE dispute_id = $1`, [
      dispute.id,
    ]);
    expect(rows).toEqual([{ status: 'approved', network_case_id: null }]);
  });

  it('read-only refuses before the processor is called', async () => {
    const { dispute } = await disputed(10_000, 2_000);
    const deps = chargebackDeps();
    await setMode(db, 'read_only');
    expect((await codeOf(withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps)))).code).toBe(
      'system_read_only',
    );
    await setMode(db, 'full');
    expect(deps.processor.fileChargebackCalls).toHaveLength(0);
    const { rows } = await db.pool.query(`SELECT 1 FROM card_chargebacks WHERE dispute_id = $1`, [dispute.id]);
    expect(rows).toHaveLength(0);
  });

  it('read-only refuses the approval and the re-drive before the processor; after recovery the tick files once', async () => {
    // An approved row the tick still owes a filing (the processor was down at request)...
    const { dispute } = await disputed(10_000, 2_000);
    const deps = chargebackDeps();
    deps.processor.scriptChargebacks({ outcome: 'unavailable' });
    await codeOf(withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps)));
    const { rows } = await db.pool.query<{ id: string }>(`SELECT id FROM card_chargebacks WHERE dispute_id = $1`, [
      dispute.id,
    ]);
    const owed = rows[0]?.id as string;
    expect(await chargebackRow(db, owed)).toMatchObject({ status: 'approved' });
    // ...and a request waiting for its second agent.
    const big = await disputed(THRESHOLD + 1_000, THRESHOLD);
    const pending = await withCtx(() => requestChargeback(agent(), big.dispute.id, { reason: 'not_received' }, deps));
    expect(pending.status).toBe('pending_approval');
    const callsBefore = deps.processor.fileChargebackCalls.length;

    await setMode(db, 'read_only');
    expect((await codeOf(withCtx(() => approveChargeback(agent(), pending.id, deps)))).code).toBe('system_read_only');
    const later = new Date(Date.now() + 120_000);
    expect(await withCtx(() => sweepChargebacks(later, deps))).toMatchObject({ redriven: 0 });
    expect(deps.processor.fileChargebackCalls).toHaveLength(callsBefore);
    expect(await chargebackRow(db, pending.id)).toMatchObject({ status: 'pending_approval' });
    expect(await chargebackRow(db, owed)).toMatchObject({ status: 'approved' });

    await setMode(db, 'full');
    expect(await withCtx(() => sweepChargebacks(later, deps))).toMatchObject({ redriven: 1 });
    expect(await chargebackRow(db, owed)).toMatchObject({ status: 'filed' });
    expect(await events(db, 'card.issuer_chargeback.filed')).toHaveLength(1);
  });
});

describe('§6.3 the guards', () => {
  it('the filing window and the cap are 409', async () => {
    const { dispute } = await disputed(10_000, 2_000);
    const deps = chargebackDeps();
    const over = await codeOf(withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud', amountCents: 2_001 }, deps)));
    expect(over).toEqual({ code: 'chargeback_exceeds_capture', details: { refundedCents: 0, chargeableCents: 2_000 } });
    await db.pool.query(`UPDATE disputes SET respond_by_at = now() - interval '1 minute' WHERE id = $1`, [dispute.id]);
    expect((await codeOf(withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps)))).code).toBe(
      'chargeback_window_expired',
    );
  });

  it('a linked refund before the request lowers the default amount and the cap, in the 409 and the audit', async () => {
    const { token, p, dispute } = await disputed(20_000, 10_000);
    await refund(token, 3_000, { networkAuthId: p.networkAuthId });
    const deps = chargebackDeps();
    const over = await codeOf(withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'incorrect_amount', amountCents: 7_001 }, deps)));
    expect(over).toEqual({ code: 'chargeback_exceeds_capture', details: { refundedCents: 3_000, chargeableCents: 7_000 } });
    const cb = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'incorrect_amount' }, deps));
    expect(cb).toMatchObject({ status: 'filed', amountCents: 7_000 });
    expect(await auditAfter(db, 'card_chargeback.request', cb.id)).toMatchObject({ refundedCents: 3_000, chargeableCents: 7_000 });
  });

  it('a linked refund landing while the request waits makes the approval 409; the row stays pending', async () => {
    const { token, p, dispute } = await disputed(THRESHOLD * 2, THRESHOLD + 10_000);
    const deps = chargebackDeps();
    const cb = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps));
    expect(cb.status).toBe('pending_approval');
    await refund(token, 20_000, { networkAuthId: p.networkAuthId });
    const refused = await codeOf(withCtx(() => approveChargeback(agent(), cb.id, deps)));
    expect(refused).toEqual({
      code: 'chargeback_exceeds_capture',
      details: { refundedCents: 20_000, chargeableCents: THRESHOLD - 10_000 },
    });
    expect((await chargebackRow(db, cb.id)).status).toBe('pending_approval');
    // An approver rejects it, and a new request for the chargeable amount files.
    await withCtx(() => rejectChargeback(agent(), cb.id, 'refund landed; refile for the remainder'));
    const again = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps));
    expect(again).toMatchObject({ status: 'filed', amountCents: THRESHOLD - 10_000 });
  });

  it('a linked refund after filing changes nothing filed and emits refund_after_filing', async () => {
    const { token, p, dispute } = await disputed(20_000, 5_000);
    const deps = chargebackDeps();
    const cb = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps));
    const refundId = await refund(token, 1_000, { networkAuthId: p.networkAuthId });
    expect(await chargebackRow(db, cb.id)).toMatchObject({ status: 'filed', amount_cents: '5000' });
    expect(await events(db, 'card.issuer_chargeback.refund_after_filing')).toEqual([
      expect.objectContaining({ chargebackId: cb.id, disputeId: dispute.id, refundCardTxnId: refundId, amountCents: 1_000 }),
    ]);
  });

  it('a force capture with no authorization is not netted against an unlinked refund', async () => {
    const { token, dispute } = await disputed(20_000, 5_000, { forced: true });
    await refund(token, 1_000);
    const cb = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, chargebackDeps()));
    expect(cb.amountCents).toBe(5_000);
  });

  it('after an expiry a new request on the same dispute files', async () => {
    const { dispute } = await disputed(THRESHOLD * 2, THRESHOLD);
    const deps = chargebackDeps();
    const cb = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps));
    expect(await withCtx(() => sweepChargebacks(new Date(Date.now() + 25 * 3_600_000), deps))).toMatchObject({ expired: 1 });
    expect((await chargebackRow(db, cb.id)).status).toBe('expired');
    expect((await codeOf(withCtx(() => approveChargeback(agent(), cb.id, deps)))).code).toBe('request_not_pending');
    const again = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud', amountCents: 1_000 }, deps));
    expect(again.status).toBe('filed');
  });

  it('a second live request on the dispute is already_charged_back', async () => {
    const { dispute } = await disputed(THRESHOLD * 2, THRESHOLD);
    const deps = chargebackDeps();
    await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps));
    expect((await codeOf(withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud', amountCents: 100 }, deps)))).code).toBe(
      'already_charged_back',
    );
  });
});

describe('§6.4 the chargeback posting: receivable first', () => {
  // C = 10,000 with W = 6,000 from the wallet and S = 4,000 fronted by suspense.
  async function fronted() {
    const holder = await cardholder(db, 6_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 10_000, { forced: true });
    expect((await wallet(db, holder.walletId)).balance).toBe(0);
    const dispute = await cardholderDispute(holder, p.refId);
    return { holder, dispute };
  }

  it('full with S > 0: credits suspense S and the wallet W', async () => {
    const { holder, dispute } = await fronted();
    const cb = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, chargebackDeps()));
    const row = await chargebackRow(db, cb.id);
    expect(await legsOf(db, row.chargeback_card_txn_id as string)).toEqual(
      sortLegs([
        [CARD_SETTLEMENT, 'debit', 10_000],
        [SUSPENSE, 'credit', 4_000],
        [holder.walletId, 'credit', 6_000],
      ]),
    );
  });

  it('partial with S > 0: cancels the receivable first, then returns cash', async () => {
    const { holder, dispute } = await fronted();
    const cb = await withCtx(() =>
      requestChargeback(agent(), dispute.id, { reason: 'incorrect_amount', amountCents: 5_000 }, chargebackDeps()),
    );
    const row = await chargebackRow(db, cb.id);
    expect(await legsOf(db, row.chargeback_card_txn_id as string)).toEqual(
      sortLegs([
        [CARD_SETTLEMENT, 'debit', 5_000],
        [SUSPENSE, 'credit', 4_000],
        [holder.walletId, 'credit', 1_000],
      ]),
    );
  });

  it('a frozen wallet takes the credit; a closed one sends it to suspense with unapplied', async () => {
    const frozen = await disputed(10_000, 2_000);
    await db.pool.query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [frozen.holder.walletId]);
    const a = await withCtx(() => requestChargeback(agent(), frozen.dispute.id, { reason: 'fraud' }, chargebackDeps()));
    expect(await legsOf(db, (await chargebackRow(db, a.id)).chargeback_card_txn_id as string)).toContainEqual([
      frozen.holder.walletId, 'credit', 2_000,
    ]);

    const closed = await disputed(10_000, 2_000);
    await db.pool.query(`UPDATE accounts SET status = 'closed' WHERE id = $1`, [closed.holder.walletId]);
    const b = await withCtx(() => requestChargeback(agent(), closed.dispute.id, { reason: 'fraud' }, chargebackDeps()));
    expect(await legsOf(db, (await chargebackRow(db, b.id)).chargeback_card_txn_id as string)).toEqual(
      sortLegs([
        [CARD_SETTLEMENT, 'debit', 2_000],
        [SUSPENSE, 'credit', 2_000],
      ]),
    );
    expect(await events(db, 'card.issuer_chargeback.unapplied')).toEqual([
      expect.objectContaining({ chargebackId: b.id, amountCents: 2_000 }),
    ]);
  });
});
