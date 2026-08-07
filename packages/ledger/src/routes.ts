import { requireAuth, requireScopes } from '@app/auth';
import { NotFoundError } from '@app/core';
import { query } from '@app/db';
import { idempotent } from '@app/idempotency';
import type { FastifyPluginAsync } from 'fastify';
import { getBalance } from './accounts.ts';
import {
  postgresWalletDirectory,
  type HotRouter,
  type IdentityGate,
  type RiskGate,
} from './ports.ts';
import { executeTransfer, type TransferRequest } from './transfers.ts';

/**
 * §5. THIN. Every handler is argument marshalling plus one call into the package; no business
 * logic at the edge. The §5.1 status table is satisfied by the error classes' own `code` and
 * `httpStatus` — `@app/http`'s error handler serializes them, so there is no mapping here to
 * drift out of sync with the table.
 */
export function ledgerRoutes(deps: {
  riskGate: RiskGate;
  identityGate: IdentityGate;
  /** Split 12's seam; absent ⇒ every write direct, exactly 02's shipped behaviour. */
  hotRouter?: HotRouter;
  /** Split 12's cache-aside swap-in for GET /v1/wallets/me; defaults to 02's primary read. */
  balanceReader?: (accountId: string) => Promise<{ availableCents: bigint; pendingCents: bigint }>;
}): FastifyPluginAsync {
  return async (fastify) => {
    fastify.post(
      '/v1/transfers',
      { preHandler: [requireScopes('wallet:write'), idempotent()] },
      async (request, reply) => {
        const principal = requireAuth(request);
        const idem = request.headers['idempotency-key'];
        const device = request.headers['x-device-id'];
        const result = await executeTransfer(
          principal,
          request.body as TransferRequest,
          {
            directory: postgresWalletDirectory,
            riskGate: deps.riskGate,
            identityGate: deps.identityGate,
            ...(deps.hotRouter !== undefined ? { hotRouter: deps.hotRouter } : {}),
          },
          {
            ...(typeof idem === 'string' ? { idempotencyKey: idem } : {}),
            ...(typeof device === 'string' ? { deviceId: device } : {}),
            ip: request.ip,
          },
        );
        // Split 12 §5: the ONE new outcome. A direct write's 200 body is unchanged, and the
        // 202 is stored and replayed by idempotent() like any other response.
        if (result.status === 'queued') return reply.code(202).send(result);
        return result;
      },
    );

    fastify.get('/v1/transfers/:id', { preHandler: requireScopes('wallet:read') }, async (request) => {
      const principal = requireAuth(request);
      const { id } = request.params as { id: string };

      // 404, NEVER 403, for a transaction belonging to someone else: a 403 confirms the id
      // exists, which turns this endpoint into an oracle for enumerating other people's
      // transaction ids. The ownership filter is in the WHERE clause for exactly that reason
      // — there is no branch that could be reordered into a leak.
      const { rows } = await query<{
        id: string;
        type: string;
        status: string;
        amount_cents: string;
        currency: string;
        note: string | null;
        counterparty_handle: string | null;
        failure_code: string | null;
        created_at: Date;
        updated_at: Date;
      }>(
        // `counterparty` is PERSPECTIVE-DEPENDENT: it is the OTHER party, whoever is asking.
        // Joining on t.counterparty_id alone showed the recipient their own handle as the
        // counterparty — @bob paying attention to who paid him saw "@bob". The CASE picks
        // the far side of the row from the viewer; for rows with no counterparty (05's
        // top-ups viewed by their initiator) it yields NULL and the field stays null.
        `SELECT t.id, t.type::text, t.status::text, t.amount_cents::text, t.currency, t.note,
                u.handle AS counterparty_handle, t.failure_code, t.created_at, t.updated_at
           FROM transactions t
           LEFT JOIN users u
             ON u.id = CASE WHEN t.initiator_id = $2 THEN t.counterparty_id
                            ELSE t.initiator_id END
          WHERE t.id = $1 AND (t.initiator_id = $2 OR t.counterparty_id = $2)`,
        [id, principal.userId],
      );
      const row = rows[0];
      if (row === undefined) throw new NotFoundError('transfer not found');

      return {
        transferId: row.id,
        type: row.type,
        status: row.status,
        amountCents: Number(row.amount_cents),
        currency: row.currency.trim(),
        note: row.note,
        counterparty:
          row.counterparty_handle === null ? null : { handle: `@${row.counterparty_handle}` },
        failureCode: row.failure_code,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      };
    });

    fastify.get('/v1/wallets/me', { preHandler: requireScopes('wallet:read') }, async (request) => {
      const principal = requireAuth(request);
      const { rows } = await query<{ id: string; currency: string }>(
        `SELECT id, currency FROM accounts
          WHERE kind = 'user_wallet' AND owner_id = $1`,
        [principal.userId],
      );
      const wallet = rows[0];
      // 404 wallet_not_found: the principal has no wallet yet (KYC not approved).
      if (wallet === undefined) throw new NotFoundError('wallet not found');

      // One row on the primary, no aggregation, no replica — unless split 12's cache-aside
      // wrapper is injected, whose version fence + awaited invalidation preserve exactly the
      // read-your-write guarantee this comment used to claim from the primary alone.
      const balance = await (deps.balanceReader ?? getBalance)(wallet.id);

      return {
        walletId: wallet.id,
        accountId: wallet.id,
        currency: wallet.currency.trim(),
        availableCents: Number(balance.availableCents),
        // Signed: negative while money is held or leaving, positive while an unsettled top-up
        // is inbound. The API deliberately does NOT compute
        // `availableCents + max(pendingCents, 0)` — a projected balance presented as a
        // balance is how users overdraw.
        pendingCents: Number(balance.pendingCents),
        asOf: new Date().toISOString(),
      };
    });
  };
}
