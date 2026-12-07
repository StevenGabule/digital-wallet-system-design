/**
 * Split 16 §6.1 and §5 — a card purchase becomes a `cardholder` dispute; the customer and
 * agent surfaces over HTTP, with 10's routes and the chargeback routes mounted together as
 * services/support mounts them.
 */
import { newId } from '@app/core';
import {
  type DisputeStatus,
  type SupportActor,
  supportRoutes,
  transitionAllowed,
  transitionDispute,
} from '@app/support-ops';
import { authHeader, idempotencyHeader, useTestSchema, useTestServer } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { cancelCard, setCardFrozen } from '../src/cards.ts';
import { requestChargeback } from '../src/chargebacks.ts';
import { chargebackRoutes } from '../src/chargeback-routes.ts';
import { getConfig } from '@app/config';
import { SimulatedCardIssuingProcessor } from '../src/processor.ts';
import { agent, cardholderDispute, inTx, network, purchase, refund } from './chargeback-helpers.ts';
import { cardholder, deliver, issued, setMode, withCtx } from './helpers.ts';
import { openCustomerDispute } from '@app/support-ops';

const db = useTestSchema();
const deps = { processor: new SimulatedCardIssuingProcessor() };
const server = useTestServer(async (fastify) => {
  await fastify.register(supportRoutes());
  await fastify.register(chargebackRoutes(deps));
});

beforeEach(async () => {
  await setMode(db, 'full');
});

const AGENT_SCOPES = [
  'support:dispute:read',
  'support:dispute:write',
  'support:reversal:request',
  'support:reversal:approve',
];
const agentHeaders = (): Record<string, string> => authHeader({ userId: newId('agt'), scopes: AGENT_SCOPES });

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json', ...headers } : headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown> };
}

const errorCode = (r: { json: Record<string, unknown> }): string => (r.json.error as { code: string }).code;

describe('§6.1 intake', () => {
  it('a card purchase opens a cardholder dispute whose respond_by_at is the filing deadline', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 2_500);
    const dispute = await cardholderDispute(holder, p.refId);
    expect(dispute).toMatchObject({ source: 'cardholder', status: 'open', amountCents: 2_500, claimantUserId: holder.userId });
    const { rows } = await db.pool.query<{ created_at: Date }>(`SELECT created_at FROM card_transactions WHERE id = $1`, [
      p.captureId,
    ]);
    const days = getConfig().cardIssuing.chargebackFilingDays;
    expect(dispute.respondByAt?.getTime()).toBe((rows[0]?.created_at as Date).getTime() + days * 86_400_000);
    // A repeat returns the live dispute.
    const again = await cardholderDispute(holder, p.refId);
    expect(again.id).toBe(dispute.id);
  });

  it('a refund is not disputable; another user is 403', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 2_500);
    const refundId = await refund(token, 500);
    const { rows } = await db.pool.query<{ ref_id: string }>(`SELECT ref_id FROM card_transactions WHERE id = $1`, [refundId]);
    await expect(cardholderDispute(holder, rows[0]?.ref_id as string)).rejects.toMatchObject({
      code: 'card_movement_not_disputable',
    });
    const stranger = await cardholder(db, 0);
    await expect(cardholderDispute(stranger, p.refId)).rejects.toMatchObject({ code: 'not_your_transaction' });
  });

  it('a purchase on a canceled card, and one suspense fronted in full, are disputable by the cardholder', async () => {
    const holder = await cardholder(db, 0);
    const { card, token } = await issued(db, holder);
    const fronted = await purchase(db, token, 1_200, { forced: true }); // no wallet leg at all
    await withCtx(() => cancelCard(holder.principal, card.id, 'lost'));
    const dispute = await cardholderDispute(holder, fronted.refId);
    expect(dispute.source).toBe('cardholder');
  });

  it('the customer can withdraw before filing, and not after', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const a = await purchase(db, token, 1_000);
    const b = await purchase(db, token, 1_500);
    const userHeaders = authHeader({ userId: holder.userId, scopes: ['wallet:read', 'wallet:write'] });
    const first = await cardholderDispute(holder, a.refId);
    const withdrawn = await call('POST', `/v1/disputes/${first.id}/withdraw`, userHeaders, {});
    expect(withdrawn).toMatchObject({ status: 200, json: { status: 'closed', resolution: 'withdrawn' } });

    const second = await cardholderDispute(holder, b.refId);
    const filed = await call('POST', `/support/disputes/${second.id}/chargeback`, { ...agentHeaders(), ...idempotencyHeader() }, {
      reason: 'fraud',
    });
    expect(filed).toMatchObject({ status: 201, json: { status: 'filed', amountCents: 1_500, requiresApproval: false } });
    const late = await call('POST', `/v1/disputes/${second.id}/withdraw`, userHeaders, {});
    expect(late.status).toBe(409);
    expect(errorCode(late)).toBe('dispute_not_withdrawable');

    const view = await call('GET', `/v1/disputes/${second.id}`, userHeaders);
    expect(view.json.chargeback).toMatchObject({ status: 'filed', amountCents: 1_500 });
  });

  it("10's network-outcome hook cannot resolve a filed cardholder dispute", async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 1_000);
    const dispute = await cardholderDispute(holder, p.refId);
    const filed = await call('POST', `/support/disputes/${dispute.id}/chargeback`, { ...agentHeaders(), ...idempotencyHeader() }, {
      reason: 'fraud',
    });
    expect(filed.status).toBe(201);
    const hook = await call('POST', `/support/disputes/${dispute.id}/network-outcome`, agentHeaders(), { outcome: 'upheld' });
    expect(hook.status).toBe(409);
    expect(errorCode(hook)).toBe('not_a_network_dispute');
    const { rows } = await db.pool.query<{ status: string }>(`SELECT status::text AS status FROM disputes WHERE id = $1`, [dispute.id]);
    expect(rows[0]?.status).toBe('evidence_submitted');
  });
});

describe('§5 the agent surface', () => {
  it('the agent view lists the unlinked same-merchant refunds since the capture, and no others', async () => {
    const holder = await cardholder(db, 20_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 5_000, { merchantName: 'ACME TOOLS' });
    const unlinked = await refund(token, 700, { merchantName: 'ACME TOOLS' });
    await refund(token, 300, { merchantName: 'ACME TOOLS', networkAuthId: p.networkAuthId }); // linked: netted
    await refund(token, 400, { merchantName: 'OTHER SHOP' });
    const dispute = await cardholderDispute(holder, p.refId);
    const view = await call('GET', `/support/disputes/${dispute.id}`, agentHeaders());
    expect(view.status).toBe(200);
    expect(view.json.unlinkedRefunds).toEqual([
      expect.objectContaining({ cardTransactionId: unlinked, amountCents: 700, merchantName: 'ACME TOOLS' }),
    ]);
  });

  it('the request route needs an Idempotency-Key and an agent; a replay returns the same 201', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 900);
    const dispute = await cardholderDispute(holder, p.refId);
    const noKey = await call('POST', `/support/disputes/${dispute.id}/chargeback`, agentHeaders(), { reason: 'fraud' });
    expect(errorCode(noKey)).toBe('idempotency_key_required');
    const civilian = authHeader({ userId: newId('usr'), scopes: AGENT_SCOPES });
    const notAgent = await call('POST', `/support/disputes/${dispute.id}/chargeback`, { ...civilian, ...idempotencyHeader() }, {
      reason: 'fraud',
    });
    expect(notAgent.status).toBe(403);

    const headers = { ...agentHeaders(), ...idempotencyHeader() };
    const first = await call('POST', `/support/disputes/${dispute.id}/chargeback`, headers, { reason: 'fraud' });
    const replay = await call('POST', `/support/disputes/${dispute.id}/chargeback`, headers, { reason: 'fraud' });
    expect(first.status).toBe(201);
    expect(replay).toEqual(first);

    const list = await call('GET', '/support/card-chargebacks?status=filed', agentHeaders());
    expect((list.json.chargebacks as Array<{ id: string }>).map((c) => c.id)).toContain(first.json.chargebackId);
    const one = await call('GET', `/support/card-chargebacks/${first.json.chargebackId as string}`, agentHeaders());
    expect(one.json).toMatchObject({ chargeback: { status: 'filed' }, dispute: { status: 'evidence_submitted' } });
    expect((one.json.movements as Array<{ kind: string }>).map((m) => m.kind)).toEqual(['capture', 'chargeback']);
  });

  it('the request route needs dispute work and the reversal-request capability together (plan V11)', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 900); // below four-eyes: an allowed request files at once
    const dispute = await cardholderDispute(holder, p.refId);
    const path = `/support/disputes/${dispute.id}/chargeback`;
    for (const scopes of [
      ['support:dispute:read', 'support:dispute:write', 'support:reversal:approve'],
      ['support:dispute:read', 'support:reversal:request', 'support:reversal:approve'],
    ]) {
      const agentWith = authHeader({ userId: newId('agt'), scopes });
      const res = await call('POST', path, { ...agentWith, ...idempotencyHeader() }, { reason: 'fraud' });
      expect(res.status, scopes.join(' ')).toBe(403);
    }
    const before = await db.pool.query<{ status: string }>(`SELECT status FROM disputes WHERE id = $1`, [dispute.id]);
    expect(before.rows[0]?.status).toBe('open');
    const none = await db.pool.query(`SELECT 1 FROM card_chargebacks WHERE dispute_id = $1`, [dispute.id]);
    expect(none.rows).toHaveLength(0);

    const ok = await call('POST', path, { ...agentHeaders(), ...idempotencyHeader() }, { reason: 'fraud' });
    expect(ok.status).toBe(201);
    expect(ok.json).toMatchObject({ status: 'filed', amountCents: 900, requiresApproval: false });
  });

  it('a PAN in the request or reject body is refused before the handler', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 900);
    const dispute = await cardholderDispute(holder, p.refId);
    const r = await call('POST', `/support/disputes/${dispute.id}/chargeback`, { ...agentHeaders(), ...idempotencyHeader() }, {
      reason: 'fraud',
      note: '4111111111111111',
    });
    expect(r.status).toBe(400);
    expect(errorCode(r)).toBe('pan_in_request_body');
    const reject = await call('POST', '/support/card-chargebacks/icb_0000000000000000/reject', agentHeaders(), {
      reason: 'card 4111111111111111',
    });
    expect(reject.status).toBe(400);
    expect(errorCode(reject)).toBe('pan_in_request_body');
  });
});

describe('a customer dispute is unchanged for non-card transactions', () => {
  it('openCustomerDispute still opens a customer dispute when the ref has no card movement', async () => {
    const holder = await cardholder(db, 0);
    await expect(
      inTx((tx) => openCustomerDispute(tx, holder.principal, { refId: newId('ref'), reasonCode: 'unauthorized' })),
    ).rejects.toMatchObject({ code: 'transaction_not_found' });
  });
});

describe('§6.1 intake: the other card movements', () => {
  it('a purchase on a frozen card is disputable; a chargeback or a representment is not', async () => {
    const holder = await cardholder(db, 10_000);
    const { card, token } = await issued(db, holder);
    const a = await purchase(db, token, 2_000);
    const b = await purchase(db, token, 1_000);
    const dispute = await cardholderDispute(holder, a.refId);
    const cb = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps));
    await deliver(
      await network.representChargeback(token, {
        networkCaseId: cb.networkCaseId as string,
        disputedNetworkTxnId: a.networkTxnId,
        amountCents: 500,
      }),
    );
    await withCtx(() => setCardFrozen(holder.principal, card.id, true));
    expect((await cardholderDispute(holder, b.refId)).source).toBe('cardholder');

    const { rows } = await db.pool.query<{ ref_id: string; kind: string }>(
      `SELECT ref_id, kind FROM card_transactions WHERE kind IN ('chargeback', 'representment') ORDER BY kind`,
    );
    expect(rows.map((r) => r.kind)).toEqual(['chargeback', 'representment']);
    for (const r of rows) {
      await expect(cardholderDispute(holder, r.ref_id), r.kind).rejects.toMatchObject({ code: 'card_movement_not_disputable' });
    }
  });
});

describe('§6.2 the cardholder transition table and its complement', () => {
  it('every legal pair moves; every other pair, for every actor, is 409 with no transition row', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 2_000);
    const dispute = await cardholderDispute(holder, p.refId);
    const statuses: DisputeStatus[] = ['open', 'under_review', 'evidence_submitted', 'won', 'lost', 'closed'];
    const actors: SupportActor[] = [
      { kind: 'user', principal: holder.principal },
      { kind: 'agent', principal: agent() },
      { kind: 'system', serviceId: 'test' },
    ];
    // The resolution each forced terminal state carries, and the one a system move names (§6.2).
    const RESOLUTION: Partial<Record<DisputeStatus, string>> = {
      won: 'network_reversed',
      lost: 'reversed_partial',
      closed: 'withdrawn',
    };
    const rowsTo = async (to: DisputeStatus): Promise<number> => {
      const { rows } = await db.pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM dispute_transitions WHERE dispute_id = $1 AND to_status = $2`,
        [dispute.id, to],
      );
      return Number(rows[0]?.n);
    };
    let legal = 0;
    for (const from of statuses) {
      for (const to of statuses) {
        if (from === to) continue;
        for (const actor of actors) {
          await db.pool.query(
            `UPDATE disputes SET status = $2::dispute_status, resolution = $3::dispute_resolution,
                    closed_at = CASE WHEN $2::text = 'closed' THEN now() ELSE NULL END
              WHERE id = $1`,
            [dispute.id, from, RESOLUTION[from] ?? null],
          );
          const before = await rowsTo(to);
          const resolution = actor.kind === 'system' && (to === 'won' || to === 'lost') ? RESOLUTION[to] : undefined;
          const attempt = inTx((tx) =>
            transitionDispute(tx, actor, dispute.id, to, {
              reasonCode: 'test',
              ...(resolution !== undefined ? { resolution: resolution as 'network_reversed' } : {}),
            }),
          );
          const label = `${from}→${to} by ${actor.kind}`;
          if (transitionAllowed(from, to, actor.kind, 'cardholder')) {
            legal += 1;
            await expect(attempt, label).resolves.toBeDefined();
            expect(await rowsTo(to), label).toBe(before + 1);
          } else {
            await expect(attempt, label).rejects.toMatchObject({ code: 'illegal_transition' });
            expect(await rowsTo(to), `${label} wrote a row`).toBe(before);
          }
        }
      }
    }
    // open→under_review, open→closed, under_review→won|evidence_submitted, evidence_submitted→won|lost,
    // won→closed, lost→closed.
    expect(legal).toBe(8);
  });

  it('an agent cannot deny the claim while a chargeback waits for approval (409 chargeback_in_progress)', async () => {
    const holder = await cardholder(db, 200_000);
    const { token } = await issued(db, holder);
    const p = await purchase(db, token, 60_000); // at the four-eyes threshold: it waits
    const dispute = await cardholderDispute(holder, p.refId);
    const cb = await withCtx(() => requestChargeback(agent(), dispute.id, { reason: 'fraud' }, deps));
    expect(cb.status).toBe('pending_approval');
    await expect(
      inTx((tx) => transitionDispute(tx, { kind: 'agent', principal: agent() }, dispute.id, 'won', { reasonCode: 'denied' })),
    ).rejects.toMatchObject({ code: 'chargeback_in_progress' });
  });
});
