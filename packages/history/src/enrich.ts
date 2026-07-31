/**
 * Split 09 plan D2 — enrichment from the ledger. Shipped emitters carry no `parties[]` or
 * `counterparty_display[]`; the indexer (as read_side_ro: SELECT on transactions,
 * ledger_entries, accounts, users, merchants) rebuilds the §7.2 envelope from the source of
 * truth in ONE batched round trip. The join happens once, at index time — the query path
 * still reads only `_source` (the N4 rule).
 *
 * Per-party amounts are the signed SUM of that account's legs across the ref FAMILY
 * (`ref`, `ref_settle`, `ref_release`) excluding released mirrors — a settled top-up nets
 * to one credit, a failed one keeps its pending leg and reads as a failed row, and the
 * merchant's NET (not the header gross) is what their side shows.
 */
import { query } from '@app/db';
import type { NormalizedTxnEvent, PartyDisplay, TxnStatus } from './types.ts';

export interface RawIndexableEvent {
  readonly eventId: string;
  readonly eventSeq: number;
  readonly type: string;
  readonly occurredAt: string;
  readonly payload: Record<string, unknown>;
}

/** The txn/ref reference every indexed event must carry, wherever its emitter put it. */
export function txnRefOf(e: RawIndexableEvent): { txnId?: string; refId?: string } | null {
  const p = e.payload;
  const txnId = [p.txnId, p.transferId, p.transactionId].find(
    (v): v is string => typeof v === 'string' && v.startsWith('txn_'),
  );
  const refId = typeof p.refId === 'string' && p.refId.startsWith('ref_') ? p.refId : undefined;
  if (txnId === undefined && refId === undefined) return null;
  return { ...(txnId !== undefined ? { txnId } : {}), ...(refId !== undefined ? { refId } : {}) };
}

interface HeaderRow {
  id: string;
  ref_id: string;
  type: string;
  status: TxnStatus;
  note: string | null;
}

interface LegRow {
  ref_root: string;
  account_id: string;
  account_kind: string;
  owner_id: string | null;
  net_cents: string;
}

interface DisplayRow {
  owner_id: string;
  kind: 'user' | 'merchant';
  handle: string | null;
  display_name: string | null;
}

/** Batch-normalize: events in, §7.2 envelopes out. An event whose txn is missing yields null. */
export async function enrichEvents(
  events: readonly RawIndexableEvent[],
): Promise<ReadonlyMap<string, NormalizedTxnEvent | null>> {
  const out = new Map<string, NormalizedTxnEvent | null>();
  const refs = new Map<string, RawIndexableEvent[]>();
  for (const e of events) {
    const r = txnRefOf(e);
    if (r === null) {
      out.set(e.eventId, null);
      continue;
    }
    const key = r.txnId ?? (r.refId as string);
    const list = refs.get(key) ?? [];
    list.push(e);
    refs.set(key, list);
  }
  if (refs.size === 0) return out;

  const keys = [...refs.keys()];
  const txnIds = keys.filter((k) => k.startsWith('txn_'));
  const refIds = keys.filter((k) => k.startsWith('ref_'));

  const { rows: headers } = await query<HeaderRow>(
    `SELECT id, ref_id, type, status, note FROM transactions
      WHERE id = ANY($1) OR ref_id = ANY($2)`,
    [txnIds, refIds],
  );
  const headerByKey = new Map<string, HeaderRow>();
  for (const h of headers) {
    headerByKey.set(h.id, h);
    headerByKey.set(h.ref_id, h);
  }

  const rootRefs = [...new Set(headers.map((h) => h.ref_id))];
  const { rows: legs } = await query<LegRow>(
    `SELECT r.root AS ref_root, e.account_id, a.kind AS account_kind, a.owner_id,
            sum(CASE WHEN e.direction = 'credit' THEN e.amount_cents ELSE -e.amount_cents END)::text AS net_cents
       FROM unnest($1::text[]) AS r(root)
       JOIN ledger_entries e
         ON e.ref_id IN (r.root, r.root || '_settle', r.root || '_release')
        AND e.state <> 'released'
       JOIN accounts a ON a.id = e.account_id
      GROUP BY r.root, e.account_id, a.kind, a.owner_id`,
    [rootRefs],
  );
  const legsByRoot = new Map<string, LegRow[]>();
  for (const leg of legs) {
    const list = legsByRoot.get(leg.ref_root) ?? [];
    list.push(leg);
    legsByRoot.set(leg.ref_root, list);
  }

  const ownerIds = [
    ...new Set(legs.map((l) => l.owner_id).filter((x): x is string => x !== null)),
  ];
  const { rows: displays } = ownerIds.length
    ? await query<DisplayRow>(
        `SELECT id AS owner_id, 'user'::text AS kind, handle, NULL::text AS display_name
           FROM users WHERE id = ANY($1)
         UNION ALL
         SELECT id AS owner_id, 'merchant'::text AS kind, NULL::text AS handle, display_name
           FROM merchants WHERE id = ANY($1)`,
        [ownerIds],
      )
    : { rows: [] as DisplayRow[] };
  const displayByOwner: Record<string, PartyDisplay> = {};
  for (const d of displays) {
    displayByOwner[d.owner_id] = {
      kind: d.kind,
      handle: d.handle,
      displayName: d.display_name ?? d.handle ?? d.owner_id.slice(0, 12),
    };
  }

  for (const [key, list] of refs) {
    const header = headerByKey.get(key);
    if (header === undefined) {
      for (const e of list) out.set(e.eventId, null);
      continue;
    }
    const parties = (legsByRoot.get(header.ref_id) ?? [])
      .filter((l) => Number(l.net_cents) !== 0)
      .map((l) => {
        const net = Number(l.net_cents);
        return {
          accountId: l.account_id,
          accountKind: l.account_kind,
          ownerId: l.owner_id,
          direction: net > 0 ? ('credit' as const) : ('debit' as const),
          amountCents: Math.abs(net),
        };
      });
    for (const e of list) {
      out.set(e.eventId, {
        eventId: e.eventId,
        eventSeq: e.eventSeq,
        occurredAt: e.occurredAt,
        txnId: header.id,
        refId: header.ref_id,
        txnType: header.type,
        txnStatus: header.status,
        note: header.note,
        parties,
        display: displayByOwner,
      });
    }
  }
  return out;
}
