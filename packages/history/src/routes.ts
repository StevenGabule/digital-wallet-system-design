/** Split 09 §5.1 — the history routes. `me` only: a walletId is never accepted from a client. */
import type { FastifyPluginAsync } from 'fastify';
import { requireAuth, requireScopes } from '@app/auth';
import { AppError } from '@app/core';
import { query } from '@app/db';
import { searchHistory, getTransaction } from './search.ts';
import type { HistoryFilters, TxnStatus, TxnType } from './types.ts';

const TYPES: readonly TxnType[] = [
  'transfer', 'topup', 'withdrawal', 'payment', 'refund', 'reversal', 'request_settlement', 'adjustment',
  'card_purchase', 'card_chargeback', 'card_representment',
];
const STATUSES: readonly TxnStatus[] = ['pending', 'completed', 'failed', 'reversed'];

function invalidFilter(message: string): AppError {
  return new AppError({ code: 'invalid_filter', httpStatus: 400, message });
}

async function walletOf(userId: string): Promise<string> {
  const { rows } = await query<{ id: string }>(
    `SELECT id FROM accounts WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = 'USD'`,
    [userId],
  );
  const id = rows[0]?.id;
  if (id === undefined) {
    throw new AppError({ code: 'wallet_not_found', httpStatus: 404, message: 'no wallet for this user' });
  }
  return id;
}

const many = (v: string | string[] | undefined): string[] | undefined =>
  v === undefined ? undefined : ([] as string[]).concat(v);

export function historyRoutes(): FastifyPluginAsync {
  return async (fastify) => {
    fastify.get(
      '/v1/wallets/me/transactions',
      { preHandler: requireScopes('wallet:read') },
      async (request) => {
        const p = requireAuth(request);
        const q = request.query as Record<string, string | string[] | undefined>;

        const known = new Set([
          'cursor', 'limit', 'from', 'to', 'type', 'status', 'direction',
          'counterparty', 'minAmount', 'maxAmount', 'q',
        ]);
        for (const key of Object.keys(q)) {
          if (!known.has(key)) throw invalidFilter(`unknown query parameter: ${key}`);
        }

        const types = many(q.type) as TxnType[] | undefined;
        if (types?.some((t) => !TYPES.includes(t))) throw invalidFilter('unknown type value');
        const statuses = many(q.status) as TxnStatus[] | undefined;
        if (statuses?.some((s) => !STATUSES.includes(s))) throw invalidFilter('unknown status value');
        const direction = q.direction as 'in' | 'out' | undefined;
        if (direction !== undefined && direction !== 'in' && direction !== 'out') {
          throw invalidFilter('direction must be in or out');
        }
        const intOrThrow = (v: string | string[] | undefined, name: string): number | undefined => {
          if (v === undefined) return undefined;
          const s = Array.isArray(v) ? v[0] : v;
          if (!/^\d+$/.test(s ?? '')) throw invalidFilter(`${name} must be a non-negative integer`);
          return Number(s);
        };

        const filters: HistoryFilters = {
          ...(typeof q.from === 'string' ? { from: q.from } : {}),
          ...(typeof q.to === 'string' ? { to: q.to } : {}),
          ...(types !== undefined ? { types } : {}),
          ...(statuses !== undefined ? { statuses } : {}),
          ...(direction !== undefined ? { direction } : {}),
          ...(typeof q.counterparty === 'string' ? { counterpartyHandle: q.counterparty } : {}),
          ...(intOrThrow(q.minAmount, 'minAmount') !== undefined
            ? { minAmountCents: intOrThrow(q.minAmount, 'minAmount') as number }
            : {}),
          ...(intOrThrow(q.maxAmount, 'maxAmount') !== undefined
            ? { maxAmountCents: intOrThrow(q.maxAmount, 'maxAmount') as number }
            : {}),
          ...(typeof q.q === 'string' ? { q: q.q } : {}),
        };

        const limitRaw = Array.isArray(q.limit) ? q.limit[0] : q.limit;
        const limit = limitRaw === undefined ? 25 : Number(limitRaw);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
          throw invalidFilter('limit must be between 1 and 100');
        }

        const walletId = await walletOf(p.userId);
        return searchHistory({
          walletId,
          limit,
          ...(typeof q.cursor === 'string' ? { cursor: q.cursor } : {}),
          filters,
        });
      },
    );

    fastify.get(
      '/v1/wallets/me/transactions/:txnId',
      { preHandler: requireScopes('wallet:read') },
      async (request) => {
        const p = requireAuth(request);
        const { txnId } = request.params as { txnId: string };
        const walletId = await walletOf(p.userId);
        const item = await getTransaction(txnId, walletId);
        return { item, meta: { consistency: 'strong', source: 'ledger' } };
      },
    );
  };
}
