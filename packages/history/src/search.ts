/**
 * Split 09 §5.1/§6.2 — the query surface. Routing on wallet_id, search_after over the index
 * sort, track_total_hits off. Redis sits strictly in front, strictly for page one, strictly
 * unfiltered; §8.1: when OpenSearch is down a warm page-1 cache still renders the home
 * screen (stale: true), anything else is 503 — never a Postgres fallback.
 */
import { AppError, log } from '@app/core';
import { redis } from '@app/config';
import { query } from '@app/db';
import { decodeCursor, encodeCursor, filterFingerprint } from './cursor.ts';
import { monthlyIndexName, READ_ALIAS } from './mapping.ts';
import { HistoryUnavailableError, osRequest } from './os-client.ts';
import { page1CacheKey } from './indexer.ts';
import type {
  HistoryFilters,
  HistoryItem,
  HistoryMeta,
  HistoryPage,
  TxnStatus,
  TxnType,
} from './types.ts';

const LAG_GAUGE_KEY = 'readside:lag:p99';
const LAG_CONTRACT_S = 5;
const PAGE1_TTL_S = 60;
const DEFAULT_WINDOW_DAYS = 90;
const MAX_WINDOW_DAYS = 400;

export interface SearchArgs {
  readonly walletId: string;
  readonly limit: number;
  readonly cursor?: string;
  readonly filters: HistoryFilters;
}

function invalidFilter(message: string): AppError {
  return new AppError({ code: 'invalid_filter', httpStatus: 400, message });
}

/** §5.1's validation table, applied before any I/O. Returns the effective window. */
export function normalizeFilters(f: HistoryFilters): { from: string; to: string } {
  const to = f.to ?? new Date().toISOString();
  const from = f.from ?? new Date(Date.parse(to) - DEFAULT_WINDOW_DAYS * 86_400_000).toISOString();
  if (Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
    throw invalidFilter('from/to must be ISO 8601');
  }
  if (Date.parse(from) >= Date.parse(to)) throw invalidFilter('from must be before to');
  if (Date.parse(to) - Date.parse(from) > MAX_WINDOW_DAYS * 86_400_000) {
    throw new AppError({
      code: 'date_range_too_wide',
      httpStatus: 400,
      message: `the range is capped at ${MAX_WINDOW_DAYS} days — use a statement for more`,
    });
  }
  for (const bound of [f.minAmountCents, f.maxAmountCents]) {
    if (bound !== undefined && (!Number.isSafeInteger(bound) || bound < 0)) {
      throw invalidFilter('amount bounds must be non-negative integer cents');
    }
  }
  if (
    f.minAmountCents !== undefined &&
    f.maxAmountCents !== undefined &&
    f.minAmountCents > f.maxAmountCents
  ) {
    throw invalidFilter('minAmount must not exceed maxAmount');
  }
  if (f.q !== undefined && f.q.length > 128) throw invalidFilter('q is capped at 128 characters');
  return { from, to };
}

function hitToItem(source: Record<string, unknown>): HistoryItem {
  const c = source.counterparty as Record<string, unknown>;
  return {
    txnId: source.txn_id as string,
    refId: source.ref_id as string,
    type: source.type as TxnType,
    status: source.status as TxnStatus,
    direction: source.direction as 'in' | 'out',
    amountCents: source.amount_cents as number,
    currency: 'USD',
    balanceAfterCents: (source.balance_after_cents as number | null) ?? null,
    counterparty: {
      kind: c.kind as HistoryItem['counterparty']['kind'],
      id: c.id as string,
      handle: (c.handle as string | null) ?? null,
      displayName: c.display_name as string,
    },
    note: (source.note as string | null) ?? null,
    occurredAt: source.occurred_at as string,
  };
}

async function openRedis(): Promise<ReturnType<typeof redis>> {
  const r = redis();
  if (!r.isOpen) await r.connect();
  return r;
}

async function lagMeta(): Promise<Pick<HistoryMeta, 'indexLagSeconds' | 'degraded'>> {
  try {
    const raw = await (await openRedis()).get(LAG_GAUGE_KEY);
    if (raw === null) return { indexLagSeconds: null, degraded: true }; // stopped consumer, not a fast one
    const lag = Number(raw);
    return { indexLagSeconds: lag, degraded: lag > LAG_CONTRACT_S };
  } catch {
    return { indexLagSeconds: null, degraded: true };
  }
}

const hasAnyFilter = (f: HistoryFilters): boolean =>
  f.from !== undefined ||
  f.to !== undefined ||
  (f.types?.length ?? 0) > 0 ||
  (f.statuses?.length ?? 0) > 0 ||
  f.direction !== undefined ||
  f.counterpartyHandle !== undefined ||
  f.minAmountCents !== undefined ||
  f.maxAmountCents !== undefined ||
  f.q !== undefined;

export async function searchHistory(args: SearchArgs): Promise<HistoryPage> {
  if (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 100) {
    throw invalidFilter('limit must be between 1 and 100');
  }
  const window = normalizeFilters(args.filters);
  const fingerprint = filterFingerprint(args.filters);
  const meta = await lagMeta();
  const asOf = new Date().toISOString();
  const cacheable = args.cursor === undefined && !hasAnyFilter(args.filters) && args.limit === 25;

  let searchAfter: [string, string] | undefined;
  if (args.cursor !== undefined) {
    const c = decodeCursor(args.cursor);
    if (c.f !== fingerprint) {
      throw new AppError({
        code: 'cursor_filter_mismatch',
        httpStatus: 409,
        message: 'the cursor was issued under different filters',
      });
    }
    searchAfter = [c.t, c.i];
  }

  if (cacheable) {
    try {
      const cached = await (await openRedis()).get(page1CacheKey(args.walletId));
      if (cached !== null) {
        const page = JSON.parse(cached) as { items: HistoryItem[]; nextCursor: string | null };
        return { ...page, meta: { ...meta, stale: false, asOf } };
      }
    } catch {
      /* redis down: fall through to OpenSearch (§8.4) */
    }
  }

  const filter: unknown[] = [
    { term: { wallet_id: args.walletId } },
    { range: { occurred_at: { gte: window.from, lt: window.to } } },
  ];
  const f = args.filters;
  if (f.types?.length) filter.push({ terms: { type: f.types } });
  if (f.statuses?.length) filter.push({ terms: { status: f.statuses } });
  if (f.direction !== undefined) filter.push({ term: { direction: f.direction } });
  if (f.counterpartyHandle !== undefined) {
    const handle = f.counterpartyHandle.replace(/^@/, '').toLowerCase();
    filter.push(
      f.counterpartyHandle.startsWith('mer_')
        ? { term: { 'counterparty.id': f.counterpartyHandle } }
        : { term: { 'counterparty.handle': handle } },
    );
  }
  if (f.minAmountCents !== undefined || f.maxAmountCents !== undefined) {
    filter.push({
      range: {
        abs_amount_cents: {
          ...(f.minAmountCents !== undefined ? { gte: f.minAmountCents } : {}),
          ...(f.maxAmountCents !== undefined ? { lte: f.maxAmountCents } : {}),
        },
      },
    });
  }
  const must: unknown[] = [];
  if (f.q !== undefined && f.q !== '') {
    must.push({
      multi_match: { query: f.q, fields: ['note', 'counterparty.display_name'] },
    });
  }

  const body = {
    query: { bool: { filter, ...(must.length ? { must } : {}) } },
    sort: [{ occurred_at: 'desc' }, { txn_id: 'desc' }],
    size: args.limit,
    track_total_hits: false,
    ...(searchAfter !== undefined ? { search_after: searchAfter } : {}),
  };

  let res;
  try {
    res = await osRequest('POST', `/${READ_ALIAS}/_search?routing=${encodeURIComponent(args.walletId)}`, body);
  } catch (e) {
    // §8.1: OpenSearch down. A warm page-1 cache still serves the home screen, stale.
    if (e instanceof HistoryUnavailableError && cacheable) {
      try {
        const cached = await (await openRedis()).get(page1CacheKey(args.walletId));
        if (cached !== null) {
          const page = JSON.parse(cached) as { items: HistoryItem[]; nextCursor: string | null };
          return { ...page, meta: { ...meta, degraded: true, stale: true, asOf } };
        }
      } catch {
        /* fall through to the 503 */
      }
    }
    throw e;
  }
  if (res.status !== 200) {
    log.error({ status: res.status, error: res.json.error }, 'history search failed');
    throw new HistoryUnavailableError();
  }

  const hits = ((res.json.hits as { hits?: { _source: Record<string, unknown> }[] }).hits ?? []);
  const items = hits.map((h) => hitToItem(h._source));
  const last = items[items.length - 1];
  const nextCursor =
    items.length === args.limit && last !== undefined
      ? encodeCursor({ v: 1, t: last.occurredAt, i: last.txnId, f: fingerprint })
      : null;

  const page: HistoryPage = { items, nextCursor, meta: { ...meta, stale: false, asOf } };
  if (cacheable) {
    try {
      await (await openRedis()).setEx(
        page1CacheKey(args.walletId),
        PAGE1_TTL_S,
        JSON.stringify({ items, nextCursor }),
      );
    } catch {
      /* cache is an optimization, never a dependency */
    }
  }
  return page;
}

// ── §5.1 the strongly consistent single-transaction read ─────────────────────────────────

export class TransactionForbiddenError extends AppError {
  constructor() {
    super({ code: 'transaction_forbidden', httpStatus: 403, message: 'not your transaction' });
  }
}
export class TransactionNotFoundError extends AppError {
  constructor() {
    super({ code: 'transaction_not_found', httpStatus: 404, message: 'no such transaction' });
  }
}

/** PK lookup against Postgres. Never touches OpenSearch — the index-lag escape hatch. */
export async function getTransaction(txnId: string, walletId: string): Promise<HistoryItem> {
  const { rows: headers } = await query<{
    id: string; ref_id: string; type: string; status: TxnStatus; note: string | null; created_at: Date;
  }>(`SELECT id, ref_id, type, status, note, created_at FROM transactions WHERE id = $1`, [txnId]);
  const header = headers[0];
  if (header === undefined) throw new TransactionNotFoundError();

  const { rows: legs } = await query<{
    account_id: string; owner_id: string | null; kind: string; net_cents: string;
  }>(
    `SELECT e.account_id, a.owner_id, a.kind,
            sum(CASE WHEN e.direction = 'credit' THEN e.amount_cents ELSE -e.amount_cents END)::text AS net_cents
       FROM ledger_entries e JOIN accounts a ON a.id = e.account_id
      WHERE e.ref_id IN ($1, $1 || '_settle', $1 || '_release') AND e.state <> 'released'
      GROUP BY e.account_id, a.owner_id, a.kind`,
    [header.ref_id],
  );
  const mine = legs.find((l) => l.account_id === walletId && Number(l.net_cents) !== 0);
  if (mine === undefined) throw new TransactionForbiddenError();

  const other = legs.find(
    (l) =>
      l.account_id !== walletId &&
      (l.kind === 'user_wallet' || l.kind === 'merchant_payout') &&
      Number(l.net_cents) !== 0,
  );
  let counterparty: HistoryItem['counterparty'];
  if (other?.owner_id != null) {
    const isMerchant = other.kind === 'merchant_payout';
    const { rows: names } = isMerchant
      ? await query<{ handle: string | null; display_name: string }>(
          `SELECT NULL AS handle, display_name FROM merchants WHERE id = $1`,
          [other.owner_id],
        )
      : await query<{ handle: string | null; display_name: string | null }>(
          `SELECT handle, handle AS display_name FROM users WHERE id = $1`,
          [other.owner_id],
        );
    counterparty = {
      kind: isMerchant ? 'merchant' : 'user',
      id: other.owner_id,
      handle: names[0]?.handle ?? null,
      displayName: names[0]?.display_name ?? other.owner_id.slice(0, 12),
    };
  } else {
    const bankish = header.type === 'topup' || header.type === 'withdrawal';
    counterparty = {
      kind: bankish ? 'bank' : 'system',
      id: bankish ? 'bank' : 'system',
      handle: null,
      displayName: bankish ? 'Bank transfer' : 'System',
    };
  }

  const net = Number(mine.net_cents);
  const TYPE_MAP: Record<string, TxnType> = {
    p2p_transfer: 'transfer', topup: 'topup', withdrawal: 'withdrawal',
    merchant_payment: 'payment', refund: 'refund', reversal: 'reversal', adjustment: 'adjustment',
  };
  return {
    txnId: header.id,
    refId: header.ref_id,
    type: TYPE_MAP[header.type] ?? 'adjustment',
    status: header.status,
    direction: net > 0 ? 'in' : 'out',
    amountCents: net,
    currency: 'USD',
    balanceAfterCents: null,
    counterparty,
    note: header.note,
    occurredAt: header.created_at.toISOString(),
  };
}

export { monthlyIndexName };
