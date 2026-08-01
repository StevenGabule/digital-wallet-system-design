/**
 * §5 — the queued-write status poll and the operator designation surface. THIN: argument
 * marshalling plus one call into the package; error classes carry their own code/status.
 */
import { requireAuth, requireScopes } from '@app/auth';
import { ValidationError } from '@app/core';
import { query, withTransaction } from '@app/db';
import { panGuard } from '@app/rails';
import type { FastifyPluginAsync } from 'fastify';
import { beginDemotion, listHotAccounts, promote } from './designation.ts';
import { HotWriteNotFoundError } from './errors.ts';
import { sendUnsentForGroup } from './post-routed.ts';

export const hotAccountRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get(
    '/v1/hot-writes/:id',
    { preHandler: requireScopes('wallet:read') },
    async (request) => {
      const principal = requireAuth(request);
      const { id } = request.params as { id: string };
      const { rows } = await query<{
        id: string;
        state: string;
        transaction_id: string | null;
        ref_id: string;
        failure_code: string | null;
        principal_id: string;
        created_at: Date;
        resolved_at: Date | null;
      }>(
        `SELECT id, state::text AS state, transaction_id, ref_id, failure_code, principal_id,
                created_at, resolved_at
           FROM hot_writes WHERE id = $1`,
        [id],
      );
      const row = rows[0];
      // 404 not 403 for a third party — a 403 turns this into an enumeration oracle (02 §5.2).
      if (row === undefined || row.principal_id !== principal.userId) {
        throw new HotWriteNotFoundError();
      }
      return {
        hotWriteId: row.id,
        status: row.state,
        transferId: row.transaction_id,
        refId: row.ref_id,
        failureCode: row.failure_code,
        queuedAt: row.created_at.toISOString(),
        resolvedAt: row.resolved_at?.toISOString() ?? null,
      };
    },
  );

  fastify.post(
    '/v1/admin/hot-accounts',
    // panGuard: `note` is client-supplied free text landing in a PAN-allow-listed column.
    { preHandler: [requireScopes('support:write'), panGuard()] },
    async (request, reply) => {
      const principal = requireAuth(request);
      const body = request.body as { accountId?: unknown; note?: unknown };
      if (typeof body.accountId !== 'string' || body.accountId === '') {
        throw new ValidationError('accountId is required');
      }
      if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 280)) {
        throw new ValidationError('note must be a string of 280 characters or fewer');
      }
      const accountId = body.accountId;
      const note = body.note as string | undefined;
      await withTransaction(
        (tx) =>
          promote(tx, {
            accountId,
            reason: 'manual',
            actorId: principal.userId,
            ...(note !== undefined ? { note } : {}),
          }),
        { isolation: 'serializable' },
      );
      const { rows } = await query<{ promoted_at: Date }>(
        'SELECT promoted_at FROM hot_accounts WHERE account_id = $1',
        [accountId],
      );
      return reply.code(201).send({
        accountId,
        state: 'hot',
        reason: 'manual',
        promotedAt: rows[0]?.promoted_at?.toISOString() ?? null,
      });
    },
  );

  fastify.delete(
    '/v1/admin/hot-accounts/:accountId',
    { preHandler: requireScopes('support:write') },
    async (request, reply) => {
      const principal = requireAuth(request);
      const { accountId } = request.params as { accountId: string };
      await withTransaction(
        (tx) => beginDemotion(tx, { accountId, actorId: principal.userId }),
        { isolation: 'serializable' },
      );
      // The drain marker rides the same after-commit send as any accepted write; the
      // sweeper is the net if this process dies first.
      await sendUnsentForGroup(accountId);
      const depth = await query<{ n: string }>(
        `SELECT count(*)::text AS n FROM hot_writes WHERE message_group_id = $1 AND state = 'queued'`,
        [accountId],
      );
      // 202, not 200: demotion is asynchronous by construction (§6.5) and a 200 would be a lie.
      return reply.code(202).send({
        accountId,
        state: 'draining',
        queuedDepth: Number(depth.rows[0]?.n ?? 0),
      });
    },
  );

  fastify.get(
    '/v1/admin/hot-accounts',
    { preHandler: requireScopes('support:read') },
    async () => listHotAccounts(),
  );
};
