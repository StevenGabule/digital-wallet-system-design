/**
 * Split 16 §5 — the agent surface for issuer chargebacks, mounted by services/support beside
 * 10's routes (plan D4). Every posting derives from the dispute's capture `ref_id`: no route
 * takes an account, a direction and an amount together, which keeps 10's route walk true.
 * Each mutating route writes 10's audit record in its own transaction.
 */
import type { FastifyPluginAsync } from 'fastify';
import { requireAuth } from '@app/auth';
import { ValidationError } from '@app/core';
import { idempotent } from '@app/idempotency';
import { panGuard } from '@app/rails';
import { requireAgent } from '@app/support-ops';
import {
  approveChargeback,
  type ChargebackDeps,
  chargebackView,
  getChargeback,
  listChargebacks,
  rejectChargeback,
  requestChargeback,
} from './chargebacks.ts';

type IdParams = { id: string };

function bodyOf(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ValidationError('body must be an object');
  }
  return body as Record<string, unknown>;
}

export function chargebackRoutes(deps: ChargebackDeps): FastifyPluginAsync {
  return async (fastify) => {
    // Below the four-eyes threshold a request files at once and credits the wallet, so it needs
    // 10's money-moving capability (reversal:request) as well as dispute work (plan V11).
    fastify.post(
      '/support/disputes/:id/chargeback',
      { preHandler: [...requireAgent('support:dispute:write', 'support:reversal:request'), panGuard(), idempotent()] },
      async (request, reply) => {
        const p = requireAuth(request);
        const { id } = request.params as IdParams;
        const body = bodyOf(request.body);
        const amount = body.amountCents;
        if (amount !== undefined && typeof amount !== 'number') throw new ValidationError('amountCents must be a number');
        if (typeof body.reason !== 'string') throw new ValidationError('reason is required');
        const cb = await requestChargeback(
          p,
          id,
          { reason: body.reason, ...(amount !== undefined ? { amountCents: amount } : {}) },
          deps,
        );
        return reply.status(201).send({
          chargebackId: cb.id,
          status: cb.status,
          amountCents: cb.amountCents,
          requiresApproval: cb.requiresApproval,
        });
      },
    );

    fastify.post(
      '/support/card-chargebacks/:id/approve',
      { preHandler: [...requireAgent('support:reversal:approve'), idempotent()] },
      async (request) => {
        const p = requireAuth(request);
        const { id } = request.params as IdParams;
        const cb = await approveChargeback(p, id, deps);
        return { chargebackId: cb.id, status: cb.status, networkCaseId: cb.networkCaseId };
      },
    );

    fastify.post(
      '/support/card-chargebacks/:id/reject',
      { preHandler: [...requireAgent('support:reversal:approve'), panGuard()] },
      async (request) => {
        const p = requireAuth(request);
        const { id } = request.params as IdParams;
        const body = bodyOf(request.body);
        if (typeof body.reason !== 'string') throw new ValidationError('reason is required');
        const cb = await rejectChargeback(p, id, body.reason);
        return { chargebackId: cb.id, status: cb.status };
      },
    );

    fastify.get('/support/card-chargebacks', { preHandler: requireAgent('support:dispute:read') }, async (request) => {
      const q = request.query as { status?: string; cursor?: string };
      const page = await listChargebacks({
        ...(q.status !== undefined ? { status: q.status } : {}),
        ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
      });
      return { chargebacks: page.chargebacks.map(chargebackView), nextCursor: page.nextCursor };
    });

    fastify.get('/support/card-chargebacks/:id', { preHandler: requireAgent('support:dispute:read') }, async (request) => {
      const { id } = request.params as IdParams;
      const found = await getChargeback(id);
      return { ...found, chargeback: chargebackView(found.chargeback) };
    });
  };
}
