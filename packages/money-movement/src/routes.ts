/** §5 — the HTTP surface. Money POSTs ride 01's idempotent(); webhooks are OUTSIDE it. */
import type { FastifyPluginAsync } from 'fastify';
import { requireAuth, requireScopes } from '@app/auth';
import { AppError, type Money } from '@app/core';
import { query } from '@app/db';
import { idempotent } from '@app/idempotency';
import type { RiskGate } from '@app/ledger';
import type { RailClock } from '@app/rails';
import { SystemRailClock } from '@app/rails';
import { getSaga, getSagaForPrincipal, startCashOut, startTopUp } from './start.ts';
import { receiveWebhook } from './webhooks.ts';
import { publicStatus, type MoneySaga } from './types.ts';

export interface MoneyRoutesDeps {
  riskGate: RiskGate;
  clock?: RailClock;
}

async function walletBalances(userId: string): Promise<{ available: number; pending: number }> {
  const { rows } = await query<{ balance_cents: string; pending_cents: string }>(
    `SELECT balance_cents::text AS balance_cents, pending_cents::text AS pending_cents
       FROM accounts WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = 'USD'`,
    [userId],
  );
  const balance = BigInt(rows[0]?.balance_cents ?? '0');
  const pending = BigInt(rows[0]?.pending_cents ?? '0');
  return {
    available: Number(balance + (pending < 0n ? pending : 0n)),
    pending: Number(pending > 0n ? pending : 0n),
  };
}

function pollView(saga: MoneySaga, idField: 'topupId' | 'withdrawalId'): Record<string, unknown> {
  return {
    [idField]: saga.txnId,
    sagaId: saga.id,
    status: publicStatus(saga.status),
    amountCents: Number(saga.amountCents),
    currency: 'USD',
    railStatus: saga.status === 'settled' ? 'settled' : null,
    returnCode: saga.railReturnCode,
    createdAt: saga.createdAt.toISOString(),
    settledAt: saga.status === 'settled' ? saga.terminalAt?.toISOString() : null,
  };
}

export function moneyMovementRoutes(deps: MoneyRoutesDeps): FastifyPluginAsync {
  return async (fastify) => {
    fastify.post(
      '/v1/topups',
      { preHandler: [requireScopes('wallet:write'), idempotent()] },
      async (request, reply) => {
        const principal = requireAuth(request);
        const body = request.body as { fundingSourceId?: string; amountCents?: number; currency?: string };
        assertBody(body);
        const idem = request.headers['idempotency-key'];
        const saga = await startTopUp(
          {
            principal,
            fundingSourceId: body.fundingSourceId as string,
            amountCents: body.amountCents as Money,
            currency: 'USD',
            ...(typeof idem === 'string' ? { idempotencyKey: idem } : {}),
            ip: request.ip,
          },
          deps,
        );
        const balances = await walletBalances(principal.userId);
        return reply.status(202).send({
          topupId: saga.txnId,
          sagaId: saga.id,
          status: 'processing',
          amountCents: Number(saga.amountCents),
          currency: 'USD',
          availableBalanceCents: balances.available,
          pendingBalanceCents: balances.pending,
          estimatedSettlementAt: new Date(Date.now() + 2 * 24 * 3600_000).toISOString(),
          createdAt: saga.createdAt.toISOString(),
        });
      },
    );

    fastify.post(
      '/v1/withdrawals',
      { preHandler: [requireScopes('wallet:write'), idempotent()] },
      async (request, reply) => {
        const principal = requireAuth(request);
        const body = request.body as { fundingSourceId?: string; amountCents?: number; currency?: string };
        assertBody(body);
        const idem = request.headers['idempotency-key'];
        const saga = await startCashOut(
          {
            principal,
            fundingSourceId: body.fundingSourceId as string,
            amountCents: body.amountCents as Money,
            currency: 'USD',
            ...(typeof idem === 'string' ? { idempotencyKey: idem } : {}),
            ip: request.ip,
          },
          deps,
        );
        const balances = await walletBalances(principal.userId);
        return reply.status(202).send({
          withdrawalId: saga.txnId,
          sagaId: saga.id,
          status: 'processing',
          amountCents: Number(saga.amountCents),
          currency: 'USD',
          availableBalanceCents: balances.available,
          pendingBalanceCents: balances.pending, // outbound is NOT pending (§5.2)
          estimatedArrivalAt: new Date(Date.now() + 3 * 24 * 3600_000).toISOString(),
          createdAt: saga.createdAt.toISOString(),
        });
      },
    );

    for (const [path, idField] of [
      ['/v1/topups/:id', 'topupId'],
      ['/v1/withdrawals/:id', 'withdrawalId'],
    ] as const) {
      fastify.get(path, { preHandler: [requireScopes('wallet:read')] }, async (request) => {
        const principal = requireAuth(request);
        const { id } = request.params as { id: string };
        // The id may be the txn_* from the 202 or the sagaId; both resolve, owner-scoped.
        let saga = id.startsWith('sag_') ? await getSaga(id) : null;
        if (saga === null) {
          const { rows } = await query<{ id: string }>(
            `SELECT id FROM money_sagas WHERE txn_id = $1`,
            [id],
          );
          saga = rows[0] !== undefined ? await getSaga(rows[0].id) : null;
        }
        if (saga === null || saga.initiatorId !== principal.userId) {
          throw new AppError({ code: 'not_found', httpStatus: 404, message: 'no such transfer' });
        }
        return pollView(saga, idField);
      });
    }

    // ── Webhooks: signature IS the authentication; raw bytes captured, never re-parsed
    //    before verification. Scoped parser so only these routes see Buffers.
    await fastify.register(async (scope) => {
      scope.addContentTypeParser(
        'application/json',
        { parseAs: 'buffer' },
        (_req, body, done) => {
          done(null, body);
        },
      );
      for (const [path, provider] of [
        ['/webhooks/ach-settlement', 'ach'],
        ['/webhooks/card-network', 'card'],
      ] as const) {
        scope.post(path, async (request, reply) => {
          const receipt = await receiveWebhook(
            {
              provider,
              rawBody: request.body as Buffer,
              signatureHeader: String(request.headers['x-rail-signature'] ?? ''),
              receivedAt: new Date(),
            },
            deps.clock ?? SystemRailClock,
          );
          if (receipt.outcome === 'duplicate') {
            return reply.status(200).send({ received: true, duplicate: true });
          }
          return reply.status(200).send({ received: true, duplicate: false });
        });
      }
    });
  };
}

function assertBody(body: {
  fundingSourceId?: string;
  amountCents?: number;
  currency?: string;
}): void {
  if (
    typeof body.fundingSourceId !== 'string' ||
    typeof body.amountCents !== 'number' ||
    (body.currency !== undefined && body.currency !== 'USD')
  ) {
    throw new AppError({ code: 'validation_failed', httpStatus: 400, message: 'malformed body' });
  }
  if (body.currency !== undefined && body.currency !== 'USD') {
    throw new AppError({ code: 'currency_unsupported', httpStatus: 422, message: 'USD only' });
  }
}
