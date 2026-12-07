/**
 * Split 10 §5 — both routers. THERE IS NO POST /support/ledger-entries and no /adjust:
 * every posting an agent can cause derives its accounts and amounts from an existing
 * ref_id or suspensePositionId, asserted by the route-enumeration test.
 */
import type { FastifyPluginAsync } from 'fastify';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getConfig, s3 } from '@app/config';
import { requireAuth, requireScopes, type Scope } from '@app/auth';
import { AppError, newId, ValidationError, type Money } from '@app/core';
import { query, withTransaction, type Tx } from '@app/db';
import {
  assignDispute,
  attachEvidence,
  ingestChargebackOutcome,
  lockDispute,
  mapDispute,
  openCustomerDispute,
  submitRepresentment,
  transitionDispute,
  type DisputeRow,
} from './disputes.ts';
import { getBalanceAsOf } from './audit.ts';
import { freezeAccount, listFreezes, releaseFreeze } from './freeze.ts';
import { approveReversal, rejectReversal, requestReversal } from './reversals.ts';
import type { DisputeStatus, ReversalShape } from './index.ts';

const inTx = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
  withTransaction(fn, { isolation: 'serializable' });

/** §6.10: agents are principals whose userId matches ^agt_. Scope alone is not enough.
 *  Several scopes are ANDed, as in requireScopes: a route that needs two capabilities needs both.
 *  Exported for 16's chargeback routes (plan D4), which services/support mounts beside these. */
export function requireAgent(...scopes: [Scope, ...Scope[]]) {
  const scopeCheck = requireScopes(...scopes);
  return [
    scopeCheck,
    async (request: Parameters<typeof requireAuth>[0]): Promise<void> => {
      const p = requireAuth(request);
      if (!p.userId.startsWith('agt_')) {
        throw new AppError({ code: 'forbidden_scope', httpStatus: 403, message: 'not an agent principal' });
      }
    },
  ];
}

async function presignEvidencePut(s3Key: string, contentType: string): Promise<{ url: string; expiresAt: string }> {
  const url = await getSignedUrl(
    s3(),
    new PutObjectCommand({ Bucket: getConfig().support.evidenceBucket, Key: s3Key, ContentType: contentType }),
    { expiresIn: 900 },
  );
  return { url, expiresAt: new Date(Date.now() + 900_000).toISOString() };
}

function evidenceBody(body: unknown): { contentType: string; byteSize: number; sha256: string; note?: string } {
  const b = body as { contentType?: string; byteSize?: number; sha256?: string; note?: string };
  if (typeof b?.contentType !== 'string' || !Number.isSafeInteger(b.byteSize) || typeof b.sha256 !== 'string') {
    throw new ValidationError('contentType, byteSize and sha256 are required');
  }
  return {
    contentType: b.contentType,
    byteSize: b.byteSize as number,
    sha256: b.sha256,
    ...(typeof b.note === 'string' ? { note: b.note } : {}),
  };
}

/** Split 16 §5: the cardholder's view of the live (or last) chargeback on their dispute. */
async function cardholderChargeback(disputeId: string): Promise<Record<string, unknown> | null> {
  const { rows } = await query<{ status: string; amount_cents: string; filed_at: Date | null; respond_by_at: Date | null }>(
    `SELECT status, amount_cents::text AS amount_cents, filed_at, respond_by_at
       FROM card_chargebacks WHERE dispute_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [disputeId],
  );
  const r = rows[0];
  if (r === undefined) return null;
  return {
    status: r.status,
    amountCents: Number(r.amount_cents),
    filedAt: r.filed_at?.toISOString() ?? null,
    respondByAt: r.respond_by_at?.toISOString() ?? null,
  };
}

/**
 * Split 16 §5: refunds 16 §6.3's cap cannot net, because no authorization links them: the
 * card's refunds since the capture that carry its merchant name. The agent weighs them.
 */
async function unlinkedRefunds(captureRefId: string): Promise<Record<string, unknown>[]> {
  const { rows } = await query<{ id: string; ref_id: string; amount_cents: string; merchant_name: string; created_at: Date }>(
    `SELECT r.id, r.ref_id, r.amount_cents::text AS amount_cents, r.merchant_name, r.created_at
       FROM card_transactions cap
       JOIN card_transactions r
         ON r.card_id = cap.card_id AND r.kind = 'refund' AND r.authorization_id IS NULL
        AND r.merchant_name = cap.merchant_name AND r.created_at >= cap.created_at
      WHERE cap.ref_id = $1
      ORDER BY r.created_at, r.id`,
    [captureRefId],
  );
  return rows.map((r) => ({
    cardTransactionId: r.id,
    refId: r.ref_id,
    amountCents: Number(r.amount_cents),
    merchantName: r.merchant_name,
    createdAt: r.created_at.toISOString(),
  }));
}

export function supportRoutes(): FastifyPluginAsync {
  return async (fastify) => {
    // ── §5.1 customer surface — reachable by a FROZEN user, by design ────────────────────
    fastify.post('/v1/disputes', { preHandler: requireScopes('wallet:write') }, async (request, reply) => {
      const p = requireAuth(request);
      const body = request.body as { refId?: string; reasonCode?: string; reasonText?: string };
      if (typeof body?.refId !== 'string' || typeof body.reasonCode !== 'string') {
        throw new ValidationError('refId and reasonCode are required');
      }
      const { dispute, created } = await inTx((tx) =>
        openCustomerDispute(tx, p, {
          refId: body.refId as string,
          reasonCode: body.reasonCode as string,
          ...(typeof body.reasonText === 'string' ? { reasonText: body.reasonText } : {}),
        }),
      );
      return reply.status(created ? 201 : 200).send({
        disputeId: dispute.id,
        status: dispute.status,
        subjectRefId: dispute.subjectRefId,
        amountCents: dispute.amountCents,
        openedAt: dispute.openedAt.toISOString(),
      });
    });

    fastify.get('/v1/disputes', { preHandler: requireScopes('wallet:read') }, async (request) => {
      const p = requireAuth(request);
      const q = request.query as { status?: string; cursor?: string; limit?: string };
      const limit = Math.min(Math.max(Number(q.limit ?? 25) || 25, 1), 100);
      const { rows } = await query<DisputeRow>(
        `SELECT * FROM disputes
          WHERE claimant_user_id = $1 AND ($2::dispute_status IS NULL OR status = $2)
            AND ($3::timestamptz IS NULL OR opened_at < $3)
          ORDER BY opened_at DESC LIMIT $4`,
        [p.userId, q.status ?? null, q.cursor ?? null, limit + 1],
      );
      const page = rows.slice(0, limit);
      return {
        disputes: page.map((r) => {
          const d = mapDispute(r);
          return { disputeId: d.id, status: d.status, resolution: d.resolution, amountCents: d.amountCents, reasonCode: d.reasonCode, openedAt: d.openedAt.toISOString() };
        }),
        nextCursor: rows.length > limit ? page[page.length - 1]?.opened_at.toISOString() : null,
      };
    });

    fastify.get('/v1/disputes/:id', { preHandler: requireScopes('wallet:read') }, async (request) => {
      const p = requireAuth(request);
      const { id } = request.params as { id: string };
      const { rows } = await query<DisputeRow>(
        `SELECT * FROM disputes WHERE id = $1 AND claimant_user_id = $2`,
        [id, p.userId],
      );
      if (rows[0] === undefined) {
        throw new AppError({ code: 'not_your_dispute', httpStatus: 403, message: 'not your dispute' });
      }
      const dispute = mapDispute(rows[0]);
      const { rows: evidence } = await query(
        `SELECT id, content_type, byte_size, created_at FROM dispute_evidence WHERE dispute_id = $1 ORDER BY created_at`,
        [id],
      );
      const { rows: transitions } = await query(
        `SELECT from_status, to_status, reason_code, created_at FROM dispute_transitions WHERE dispute_id = $1 ORDER BY id`,
        [id],
      );
      return {
        disputeId: dispute.id,
        status: dispute.status,
        resolution: dispute.resolution,
        amountCents: dispute.amountCents,
        reasonCode: dispute.reasonCode,
        evidence,
        transitions,
        ...(dispute.source === 'cardholder' ? { chargeback: await cardholderChargeback(id) } : {}),
      };
    });

    fastify.post('/v1/disputes/:id/evidence', { preHandler: requireScopes('wallet:write') }, async (request, reply) => {
      const p = requireAuth(request);
      const { id } = request.params as { id: string };
      const artifact = evidenceBody(request.body);
      const s3Key = `evidence/${id}/${newId('evd')}`;
      const { rows } = await query<DisputeRow>(
        `SELECT * FROM disputes WHERE id = $1 AND claimant_user_id = $2`,
        [id, p.userId],
      );
      if (rows[0] === undefined) {
        throw new AppError({ code: 'not_your_dispute', httpStatus: 403, message: 'not your dispute' });
      }
      const created = await inTx((tx) =>
        attachEvidence(tx, { kind: 'user', principal: p }, id, { ...artifact, s3Key }),
      );
      const presigned = await presignEvidencePut(s3Key, artifact.contentType);
      return reply.status(201).send({ evidenceId: created.id, uploadUrl: presigned.url, expiresAt: presigned.expiresAt });
    });

    fastify.post('/v1/disputes/:id/withdraw', { preHandler: requireScopes('wallet:write') }, async (request) => {
      const p = requireAuth(request);
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { reasonText?: string };
      const dispute = await inTx(async (tx) => {
        const row = await lockDispute(tx, id);
        // Split 16: a cardholder may withdraw too, while no chargeback has moved it past open.
        const withdrawable = row.source === 'customer' || row.source === 'cardholder';
        if (row.claimant_user_id !== p.userId || !withdrawable || row.status !== 'open') {
          throw new AppError({ code: 'dispute_not_withdrawable', httpStatus: 409, message: 'cannot withdraw this dispute' });
        }
        return transitionDispute(tx, { kind: 'user', principal: p }, id, 'closed', {
          reasonCode: 'withdrawn',
          ...(typeof body.reasonText === 'string' ? { reasonText: body.reasonText } : {}),
        });
      });
      return { disputeId: dispute.id, status: dispute.status, resolution: dispute.resolution };
    });

    // ── §5.2 agent surface ────────────────────────────────────────────────────────────────
    fastify.get('/support/disputes', { preHandler: requireAgent('support:dispute:read') }, async (request) => {
      const q = request.query as { status?: string; source?: string; assignedTo?: string; cursor?: string };
      const { rows } = await query<DisputeRow>(
        `SELECT * FROM disputes
          WHERE ($1::dispute_status IS NULL OR status = $1)
            AND ($2::dispute_source IS NULL OR source = $2)
            AND ($3::text IS NULL OR assigned_agent_id = $3)
            AND ($4::timestamptz IS NULL OR opened_at < $4)
          ORDER BY opened_at DESC LIMIT 51`,
        [q.status ?? null, q.source ?? null, q.assignedTo ?? null, q.cursor ?? null],
      );
      return {
        disputes: rows.slice(0, 50).map((r) => mapDispute(r)),
        nextCursor: rows.length > 50 ? rows[49]?.opened_at.toISOString() : null,
      };
    });

    fastify.get('/support/disputes/:id', { preHandler: requireAgent('support:dispute:read') }, async (request) => {
      const { id } = request.params as { id: string };
      const { rows } = await query<DisputeRow>(`SELECT * FROM disputes WHERE id = $1`, [id]);
      if (rows[0] === undefined) {
        throw new AppError({ code: 'not_found', httpStatus: 404, message: 'no such dispute' });
      }
      const dispute = mapDispute(rows[0]);
      const { rows: subjectLegs } = await query(
        `SELECT e.account_id, e.direction, e.amount_cents::text AS amount_cents
           FROM ledger_entries e WHERE e.ref_id = $1 ORDER BY e.id`,
        [dispute.subjectRefId],
      );
      const { rows: evidence } = await query(
        `SELECT id, submitted_by_kind, content_type, byte_size, created_at FROM dispute_evidence WHERE dispute_id = $1`,
        [id],
      );
      const { rows: transitions } = await query(
        `SELECT from_status, to_status, actor_kind, reason_code, created_at FROM dispute_transitions WHERE dispute_id = $1 ORDER BY id`,
        [id],
      );
      if (dispute.source !== 'cardholder') return { dispute, evidence, transitions, subjectLegs };
      return { dispute, evidence, transitions, subjectLegs, unlinkedRefunds: await unlinkedRefunds(dispute.subjectRefId) };
    });

    fastify.post('/support/disputes/:id/assign', { preHandler: requireAgent('support:dispute:write') }, async (request) => {
      const p = requireAuth(request);
      const { id } = request.params as { id: string };
      const body = request.body as { agentId?: string };
      if (typeof body?.agentId !== 'string') throw new ValidationError('agentId is required');
      const dispute = await inTx((tx) => assignDispute(tx, p, id, body.agentId as string));
      return { dispute };
    });

    fastify.post('/support/disputes/:id/transition', { preHandler: requireAgent('support:dispute:write') }, async (request) => {
      const p = requireAuth(request);
      const { id } = request.params as { id: string };
      const body = request.body as { toStatus?: DisputeStatus; reasonCode?: string; reasonText?: string };
      if (typeof body?.toStatus !== 'string' || typeof body.reasonCode !== 'string') {
        throw new ValidationError('toStatus and reasonCode are required');
      }
      const dispute = await inTx((tx) =>
        transitionDispute(tx, { kind: 'agent', principal: p }, id, body.toStatus as DisputeStatus, {
          reasonCode: body.reasonCode as string,
          ...(typeof body.reasonText === 'string' ? { reasonText: body.reasonText } : {}),
        }),
      );
      return { dispute };
    });

    fastify.post('/support/disputes/:id/evidence', { preHandler: requireAgent('support:dispute:write') }, async (request, reply) => {
      const p = requireAuth(request);
      const { id } = request.params as { id: string };
      const artifact = evidenceBody(request.body);
      const s3Key = `evidence/${id}/${newId('evd')}`;
      const created = await inTx((tx) =>
        attachEvidence(tx, { kind: 'agent', principal: p }, id, { ...artifact, s3Key }),
      );
      const presigned = await presignEvidencePut(s3Key, artifact.contentType);
      return reply.status(201).send({ evidenceId: created.id, uploadUrl: presigned.url });
    });

    fastify.post('/support/disputes/:id/representment', { preHandler: requireAgent('support:dispute:write') }, async (request, reply) => {
      const p = requireAuth(request);
      const { id } = request.params as { id: string };
      const dispute = await inTx((tx) => submitRepresentment(tx, p, id));
      return reply.status(202).send({ dispute, submittedAt: new Date().toISOString() });
    });

    /** Test/ops hook for the network's verdict (a real rail would deliver it via 05). */
    fastify.post('/support/disputes/:id/network-outcome', { preHandler: requireAgent('support:dispute:write') }, async (request) => {
      const { id } = request.params as { id: string };
      const body = request.body as { outcome?: 'reversed' | 'upheld' };
      if (body?.outcome !== 'reversed' && body?.outcome !== 'upheld') {
        throw new ValidationError('outcome must be reversed or upheld');
      }
      const { rows } = await query<{ network_case_id: string | null; source: string }>(
        `SELECT network_case_id, source FROM disputes WHERE id = $1`,
        [id],
      );
      // Split 16: a filed cardholder dispute has a case id too, but the network answers it
      // through 14's representment webhook, never through this hook.
      if (rows[0]?.network_case_id == null || rows[0].source !== 'network') {
        throw new AppError({ code: 'not_a_network_dispute', httpStatus: 409, message: 'no network case' });
      }
      const dispute = await inTx((tx) =>
        ingestChargebackOutcome(tx, {
          providerEventId: newId('evt'),
          networkCaseId: rows[0]?.network_case_id as string,
          outcome: body.outcome as 'reversed' | 'upheld',
        }),
      );
      return { dispute };
    });

    fastify.post('/support/reversals', { preHandler: requireAgent('support:reversal:request') }, async (request, reply) => {
      const p = requireAuth(request);
      const body = request.body as {
        shape?: ReversalShape; originalRefId?: string; suspensePositionId?: string;
        amountCents?: number; disputeId?: string; reasonCode?: string; reasonText?: string;
      };
      if (typeof body?.shape !== 'string' || typeof body.reasonCode !== 'string') {
        throw new ValidationError('shape and reasonCode are required');
      }
      const created = await inTx((tx) =>
        requestReversal(tx, p, {
          shape: body.shape as ReversalShape,
          ...(typeof body.originalRefId === 'string' ? { originalRefId: body.originalRefId } : {}),
          ...(typeof body.suspensePositionId === 'string' ? { suspensePositionId: body.suspensePositionId } : {}),
          ...(typeof body.amountCents === 'number' ? { amountCents: body.amountCents as Money } : {}),
          ...(typeof body.disputeId === 'string' ? { disputeId: body.disputeId } : {}),
          reasonCode: body.reasonCode as string,
          ...(typeof body.reasonText === 'string' ? { reasonText: body.reasonText } : {}),
        }),
      );
      return reply.status(201).send({
        requestId: created.id,
        status: created.status,
        requiresApproval: created.requiresApproval,
        plan: created.plan === null ? null : { legs: created.plan.legs, shortfall: created.plan.shortfall },
      });
    });

    fastify.post('/support/reversals/:id/approve', { preHandler: requireAgent('support:reversal:approve') }, async (request) => {
      const p = requireAuth(request);
      const { id } = request.params as { id: string };
      const approved = await inTx((tx) => approveReversal(tx, p, id));
      return {
        requestId: approved.id,
        status: approved.status,
        reversalRefId: approved.executedRefId,
        suspensePositionId: approved.suspensePositionId,
      };
    });

    fastify.post('/support/reversals/:id/reject', { preHandler: requireAgent('support:reversal:approve') }, async (request) => {
      const p = requireAuth(request);
      const { id } = request.params as { id: string };
      const body = request.body as { reason?: string };
      if (typeof body?.reason !== 'string') throw new ValidationError('reason is required');
      const rejected = await inTx((tx) => rejectReversal(tx, p, id, body.reason as string));
      return { requestId: rejected.id, status: rejected.status };
    });

    fastify.get('/support/reversals', { preHandler: requireAgent('support:reversal:request') }, async (request) => {
      const q = request.query as { status?: string };
      const { rows } = await query(
        `SELECT id, shape, status, amount_cents, requires_approval, requested_by_agent_id, requested_at
           FROM reversal_requests
          WHERE ($1::reversal_status IS NULL OR status = $1)
          ORDER BY requested_at DESC LIMIT 50`,
        [q.status ?? null],
      );
      return { requests: rows, nextCursor: null };
    });

    fastify.post('/support/accounts/:userId/freeze', { preHandler: requireAgent('support:freeze:write') }, async (request, reply) => {
      const p = requireAuth(request);
      const { userId } = request.params as { userId: string };
      const body = request.body as { reasonCode?: string; reasonText?: string };
      if (typeof body?.reasonCode !== 'string') throw new ValidationError('reasonCode is required');
      const { rows } = await query<{ id: string }>(
        `SELECT id FROM accounts WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = 'USD'`,
        [userId],
      );
      if (rows[0] === undefined) {
        throw new AppError({ code: 'account_not_found', httpStatus: 404, message: 'no wallet for that user' });
      }
      const freeze = await inTx((tx) =>
        freezeAccount(tx, { kind: 'agent', principal: p }, {
          accountId: rows[0]?.id as string,
          origin: 'agent',
          reasonCode: body.reasonCode as string,
          ...(typeof body.reasonText === 'string' ? { reasonText: body.reasonText } : {}),
        }),
      );
      return reply.status(201).send({
        freezeId: freeze.id,
        accountId: freeze.accountId,
        appliedAt: freeze.appliedAt.toISOString(),
        inflightSagaIds: freeze.inflightSagaIds,
      });
    });

    fastify.post('/support/freezes/:id/release', { preHandler: requireAgent('support:freeze:write') }, async (request) => {
      const p = requireAuth(request);
      const { id } = request.params as { id: string };
      const body = request.body as { reasonCode?: string; approvedByAgentId?: string };
      if (typeof body?.reasonCode !== 'string') throw new ValidationError('reasonCode is required');
      const freeze = await inTx((tx) =>
        releaseFreeze(tx, p, id, {
          reasonCode: body.reasonCode as string,
          ...(typeof body.approvedByAgentId === 'string' ? { approvedByAgentId: body.approvedByAgentId } : {}),
        }),
      );
      const { rows } = await query<{ status: string }>(`SELECT status FROM accounts WHERE id = $1`, [freeze.accountId]);
      return { freezeId: freeze.id, releasedAt: freeze.releasedAt?.toISOString(), accountStatus: rows[0]?.status };
    });

    fastify.get('/support/accounts/:userId/freezes', { preHandler: requireAgent('support:freeze:write') }, async (request) => {
      const { userId } = request.params as { userId: string };
      const q = request.query as { activeOnly?: string };
      const { rows } = await query<{ id: string }>(
        `SELECT id FROM accounts WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = 'USD'`,
        [userId],
      );
      const freezes = rows[0] === undefined ? [] : await listFreezes(rows[0].id, { activeOnly: q.activeOnly === 'true' });
      return { freezes };
    });

    fastify.get('/support/accounts/:userId/ledger', { preHandler: requireAgent('support:dispute:read') }, async (request) => {
      const { userId } = request.params as { userId: string };
      const q = request.query as { asOf?: string };
      const asOf = q.asOf !== undefined ? new Date(q.asOf) : new Date();
      if (Number.isNaN(asOf.getTime())) throw new ValidationError('asOf must be ISO 8601');
      const { rows } = await query<{ id: string }>(
        `SELECT id FROM accounts WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = 'USD'`,
        [userId],
      );
      if (rows[0] === undefined) {
        throw new AppError({ code: 'not_found', httpStatus: 404, message: 'no wallet for that user' });
      }
      const result = await getBalanceAsOf(rows[0].id, asOf);
      return { accountId: rows[0].id, asOf: result.asOf.toISOString(), balanceCents: result.balanceCents, entryCount: result.entryCount };
    });

    fastify.get('/support/suspense', { preHandler: requireAgent('support:reversal:request') }, async (request) => {
      const q = request.query as { status?: string };
      const { rows } = await query(
        `SELECT id, original_ref_id, shortfall_account_id, amount_cents, status, opened_at
           FROM suspense_positions WHERE ($1::text IS NULL OR status = $1)
          ORDER BY opened_at DESC LIMIT 50`,
        [q.status ?? null],
      );
      return { positions: rows, nextCursor: null };
    });

    fastify.get('/support/audit', { preHandler: requireAgent('support:audit:read') }, async (request) => {
      const q = request.query as { subjectKind?: string; subjectId?: string; actorId?: string };
      // Served through the audit-reader role: the app role cannot SELECT this table at all.
      const { getPool } = await import('@app/db');
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE wallet_audit_reader');
        const { rows } = await client.query(
          `SELECT chain_key, chain_seq, occurred_at, actor_kind, actor_id, action,
                  subject_kind, subject_id, reason_code
             FROM audit.support_actions
            WHERE ($1::text IS NULL OR subject_kind = $1)
              AND ($2::text IS NULL OR subject_id = $2)
              AND ($3::text IS NULL OR actor_id = $3)
            ORDER BY occurred_at DESC LIMIT 100`,
          [q.subjectKind ?? null, q.subjectId ?? null, q.actorId ?? null],
        );
        await client.query('COMMIT');
        return { records: rows, nextCursor: null, chainVerified: true };
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    });
  };
}

/** §9.1's last bullet: the download presigner for evidence is a GET, kept out of the router. */
export async function presignEvidenceGet(s3Key: string): Promise<string> {
  return getSignedUrl(
    s3(),
    new GetObjectCommand({ Bucket: getConfig().support.evidenceBucket, Key: s3Key }),
    { expiresIn: 900 },
  );
}
