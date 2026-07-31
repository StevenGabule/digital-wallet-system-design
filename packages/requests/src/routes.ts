/** Split 08 §5 — the HTTP surface, thin. The two creates and accept ride 01's idempotent(). */
import type { FastifyPluginAsync } from 'fastify';
import { requireAuth, requireScopes } from '@app/auth';
import { ValidationError } from '@app/core';
import { idempotent } from '@app/idempotency';
import { panGuard } from '@app/rails';
import {
  acceptRequest,
  cancelRequest,
  createRequest,
  declineRequest,
  getRequest,
  listRequests,
} from './requests.ts';
import { cancelSplit, createSplit, getSplit } from './splits.ts';
import type { MoneyRequest, PayeeIdentifier, RequestDeps, RequestStatus, SplitView } from './types.ts';

function payeeFrom(body: Record<string, unknown>, prefix: 'payer'): PayeeIdentifier {
  const userId = body[`${prefix}UserId`];
  const handle = body[`${prefix}Handle`];
  const phone = body[`${prefix}Phone`];
  const given = [userId, handle, phone].filter((v) => typeof v === 'string');
  if (given.length !== 1) {
    throw new ValidationError(`exactly one of ${prefix}UserId, ${prefix}Handle, ${prefix}Phone is required`);
  }
  if (typeof userId === 'string') return { userId };
  if (typeof handle === 'string') return { handle };
  return { phone: phone as string };
}

function requestView(r: MoneyRequest): Record<string, unknown> {
  return {
    requestId: r.id,
    status: r.status,
    requesterId: r.requesterId,
    payerId: r.payerId,
    amountCents: Number(r.amountCents),
    currency: r.currency,
    note: r.note ?? null,
    splitId: r.splitId ?? null,
    transferId: r.transferId ?? null,
    expiresAt: r.expiresAt.toISOString(),
    resolvedAt: r.resolvedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  };
}

function splitView(s: SplitView): Record<string, unknown> {
  return {
    splitId: s.id,
    creatorId: s.creatorId,
    status: s.status,
    totalCents: Number(s.totalCents),
    currency: s.currency,
    mode: s.mode,
    memo: s.memo ?? null,
    collectedCents: Number(s.collectedCents),
    outstandingCents: Number(s.outstandingCents),
    participants: s.participants.map((x) => ({
      position: x.position,
      payerId: x.payerId,
      shareCents: Number(x.shareCents),
      requestId: x.requestId ?? null,
      status: x.status,
    })),
    createdAt: s.createdAt.toISOString(),
    cancelledAt: s.cancelledAt?.toISOString() ?? null,
  };
}

export function requestRoutes(deps: RequestDeps): FastifyPluginAsync {
  return async (fastify) => {
    fastify.post(
      '/v1/requests',
      { preHandler: [requireScopes('wallet:write'), panGuard(), idempotent()] },
      async (request, reply) => {
        const p = requireAuth(request);
        const body = request.body as Record<string, unknown>;
        if (typeof body !== 'object' || body === null) throw new ValidationError('a JSON body is required');
        const created = await createRequest(p, {
          payer: payeeFrom(body, 'payer'),
          amountCents: body.amountCents as number,
          ...(typeof body.note === 'string' ? { note: body.note } : {}),
        });
        return reply.status(201).send(requestView(created));
      },
    );

    fastify.get('/v1/requests/:id', { preHandler: requireScopes('wallet:read') }, async (request) => {
      const p = requireAuth(request);
      return requestView(await getRequest(p, (request.params as { id: string }).id));
    });

    fastify.get('/v1/requests', { preHandler: requireScopes('wallet:read') }, async (request) => {
      const p = requireAuth(request);
      const q = request.query as { role?: string; status?: string | string[]; cursor?: string; limit?: string };
      if (q.role !== 'payer' && q.role !== 'requester') {
        throw new ValidationError('role=payer|requester is required');
      }
      const statuses = q.status === undefined ? undefined : ([] as string[]).concat(q.status);
      const page = await listRequests(p, {
        role: q.role,
        ...(statuses !== undefined ? { status: statuses as RequestStatus[] } : {}),
        ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
        ...(q.limit !== undefined ? { limit: Number(q.limit) } : {}),
      });
      return {
        requests: page.items.map(requestView),
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      };
    });

    fastify.post(
      '/v1/requests/:id/accept',
      { preHandler: [requireScopes('wallet:write'), idempotent()] },
      async (request) => {
        const p = requireAuth(request);
        const idem = request.headers['idempotency-key'];
        const result = await acceptRequest(p, (request.params as { id: string }).id, deps, {
          ...(typeof idem === 'string' ? { idempotencyKey: idem } : {}),
          ip: request.ip,
        });
        return {
          requestId: result.request.id,
          status: result.request.status,
          transferId: result.transfer.transferId,
          amountCents: Number(result.request.amountCents),
          newAvailableBalanceCents: Number(result.transfer.fromAvailableCents),
        };
      },
    );

    fastify.post('/v1/requests/:id/decline', { preHandler: requireScopes('wallet:write') }, async (request) => {
      const p = requireAuth(request);
      return requestView(await declineRequest(p, (request.params as { id: string }).id));
    });

    fastify.post('/v1/requests/:id/cancel', { preHandler: requireScopes('wallet:write') }, async (request) => {
      const p = requireAuth(request);
      return requestView(await cancelRequest(p, (request.params as { id: string }).id));
    });

    fastify.post(
      '/v1/bill-splits',
      { preHandler: [requireScopes('wallet:write'), panGuard(), idempotent()] },
      async (request, reply) => {
        const p = requireAuth(request);
        const body = request.body as {
          totalCents?: number;
          memo?: string;
          mode?: 'even' | 'custom';
          participants?: Array<Record<string, unknown>>;
        };
        if (typeof body !== 'object' || body === null) throw new ValidationError('a JSON body is required');
        if (body.mode !== 'even' && body.mode !== 'custom') {
          throw new ValidationError('mode must be even or custom');
        }
        if (!Array.isArray(body.participants)) throw new ValidationError('participants is required');
        const created = await createSplit(p, {
          totalCents: body.totalCents as number,
          mode: body.mode,
          ...(typeof body.memo === 'string' ? { memo: body.memo } : {}),
          participants: body.participants.map((x) => ({
            payer: payeeFrom(x, 'payer'),
            ...(typeof x.shareCents === 'number' ? { shareCents: x.shareCents } : {}),
          })),
        });
        return reply.status(201).send(splitView(created));
      },
    );

    fastify.get('/v1/bill-splits/:id', { preHandler: requireScopes('wallet:read') }, async (request) => {
      const p = requireAuth(request);
      return splitView(await getSplit(p, (request.params as { id: string }).id));
    });

    fastify.post('/v1/bill-splits/:id/cancel', { preHandler: requireScopes('wallet:write') }, async (request) => {
      const p = requireAuth(request);
      return splitView(await cancelSplit(p, (request.params as { id: string }).id));
    });
  };
}
