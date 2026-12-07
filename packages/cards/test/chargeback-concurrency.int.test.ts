/**
 * Split 16 §8 — races, each run with Promise.all against the real database: one chargeback per
 * dispute, one posting per filing, one outcome per representment, and the cap held across a
 * racing refund and across sibling captures (§6.3's SERIALIZABLE plain reads).
 */
import { sweepDisputeDeadlines } from '@app/support-ops';
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { approveChargeback, fileChargeback, requestChargeback, sweepChargebacks } from '../src/chargebacks.ts';
import {
  agent,
  auditAfter,
  cardholderDispute,
  chargebackDeps,
  clearMore,
  events,
  network,
  purchase,
  refund,
} from './chargeback-helpers.ts';
import { cardholder, deliverAsNetwork, issued, setMode, withCtx } from './helpers.ts';

const db = useTestSchema();

beforeEach(async () => {
  await setMode(db, 'full');
});

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await db.pool.query<{ n: string }>(sql, params);
  return Number(rows[0]?.n ?? 0);
}

describe('§8 races', () => {
  it('two requests on one dispute yield one chargeback', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 2_000);
    const dispute = await cardholderDispute(holder, p.refId);
    const deps = chargebackDeps();
    const results = await Promise.allSettled([
      withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps)),
      withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps)),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((rejected.reason as { code: string }).code).toBe('already_charged_back');
    expect(await count(`SELECT count(*)::text AS n FROM card_chargebacks WHERE dispute_id = $1`, [dispute.id])).toBe(1);
    expect(await count(`SELECT count(*)::text AS n FROM card_transactions WHERE kind = 'chargeback'`)).toBe(1);
  });

  it('an approval racing the re-drive yields one posting', async () => {
    const holder = await cardholder(db, 120_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 60_000);
    const dispute = await cardholderDispute(holder, p.refId);
    const deps = chargebackDeps();
    const cb = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps));
    deps.processor.scriptChargebacks({ outcome: 'unavailable' });
    await expect(withCtx(() => approveChargeback(agent(), cb.id, deps))).rejects.toMatchObject({
      code: 'card_processor_unavailable',
    });
    // The approver's retry and the tick's re-drive meet at tx2's chargeback lock.
    await Promise.allSettled([
      withCtx(() => fileChargeback(cb.id, deps)),
      withCtx(() => sweepChargebacks(new Date(Date.now() + 120_000), deps)),
    ]);
    expect(await count(`SELECT count(*)::text AS n FROM card_transactions WHERE kind = 'chargeback'`)).toBe(1);
    expect(await events(db, 'card.issuer_chargeback.filed')).toHaveLength(1);
  });

  it('a representment racing the deadline sweeper yields one outcome', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 2_000);
    const dispute = await cardholderDispute(holder, p.refId);
    const cb = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, chargebackDeps()));
    await db.pool.query(`UPDATE disputes SET respond_by_at = now() - interval '1 second' WHERE id = $1`, [dispute.id]);
    const signed = await network.representChargeback(token, {
      networkCaseId: cb.networkCaseId as string,
      disputedNetworkTxnId: p.networkTxnId,
      amountCents: 2_000,
    });
    await Promise.allSettled([deliverAsNetwork(signed), withCtx(() => sweepDisputeDeadlines())]);
    await deliverAsNetwork(signed); // the processor's redelivery, if its first copy lost a race
    expect(
      await count(
        `SELECT count(*)::text AS n FROM dispute_transitions WHERE dispute_id = $1 AND to_status IN ('won', 'lost')`,
        [dispute.id],
      ),
    ).toBe(1);
    expect(await count(`SELECT count(*)::text AS n FROM card_transactions WHERE kind = 'representment'`)).toBe(1);
    const { rows } = await db.pool.query<{ status: string }>(`SELECT status::text AS status FROM disputes WHERE id = $1`, [dispute.id]);
    expect(rows[0]?.status).toBe('closed');
  });

  it('a request racing a linked refund either nets it or reports it', async () => {
    const holder = await cardholder(db, 20_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 10_000);
    const dispute = await cardholderDispute(holder, p.refId);
    const refundMessage = await network.refund(token, { amountCents: 2_500, authorizationId: p.networkAuthId });
    const [requested] = await Promise.allSettled([
      withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, chargebackDeps())),
      deliverAsNetwork(refundMessage),
    ]);
    expect(requested.status).toBe('fulfilled');
    const cb = (requested as PromiseFulfilledResult<{ id: string; amountCents: number }>).value;
    const audit = await auditAfter(db, 'card_chargeback.request', cb.id);
    const reported = (await events(db, 'card.issuer_chargeback.refund_after_filing')).filter((e) => e.chargebackId === cb.id);
    if (audit.refundedCents === 2_500) {
      expect(cb.amountCents).toBe(7_500); // netted
      expect(reported).toHaveLength(0);
    } else {
      expect(audit.refundedCents).toBe(0);
      expect(reported).toEqual([expect.objectContaining({ amountCents: 2_500 })]); // reported
    }
  });

  it('two requests on sibling captures of one authorization never exceed the cap together', async () => {
    const holder = await cardholder(db, 20_000);
    const { token } = await issued(db, holder);
    const first = await purchase(db, token, 6_000, { authorizeCents: 10_000, final: false });
    const second = await clearMore(db, token, first.networkAuthId as string, 4_000);
    await refund(token, 3_000, { networkAuthId: first.networkAuthId });
    const a = await cardholderDispute(holder, first.refId);
    const b = await cardholderDispute(holder, second.refId);
    const results = await Promise.allSettled([
      withCtx(() => requestChargeback(agent(), a.id, { reason: 'fraud' }, chargebackDeps())),
      withCtx(() => requestChargeback(agent(), b.id, { reason: 'fraud' }, chargebackDeps())),
    ]);
    for (const r of results) {
      if (r.status === 'rejected') expect((r.reason as { code: string }).code).toBe('chargeback_exceeds_capture');
    }
    // captured 10,000 − refunded 3,000: the live chargebacks together claim at most 7,000.
    expect(
      await count(
        `SELECT COALESCE(sum(amount_cents), 0)::text AS n FROM card_chargebacks
          WHERE status IN ('pending_approval', 'approved', 'filed', 'represented')`,
      ),
    ).toBeLessThanOrEqual(7_000);
  });
});
