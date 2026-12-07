/**
 * Split 09 §6.3 — the projection. Pure: one normalized event in, zero to two documents out.
 * The transaction-not-entry model is enforced HERE: internal accounts never get a document,
 * a fee leg is not a user-facing row, and an event with zero user-facing parties yields [].
 */
import { monthlyIndexName } from './mapping.ts';
import type { Counterparty, NormalizedParty, NormalizedTxnEvent, TxnDoc, TxnType } from './types.ts';

const USER_FACING_KINDS = new Set(['user_wallet', 'merchant_payout']);

/** 02's transaction_type → the user-facing vocabulary. `fee` is internal by definition. */
const TYPE_MAP: Readonly<Record<string, TxnType>> = {
  p2p_transfer: 'transfer',
  topup: 'topup',
  withdrawal: 'withdrawal',
  merchant_payment: 'payment',
  refund: 'refund',
  reversal: 'reversal',
  adjustment: 'adjustment',
  card_purchase: 'card_purchase', // split 14 — a card refund is 02's plain `refund`
  card_chargeback: 'card_chargeback', // split 16 — the issuer's chargeback credit
  card_representment: 'card_representment', // split 16 — the merchant's representment debit
};

/** The system-side counterparty when the other leg(s) are internal accounts. */
function systemCounterparty(txnType: TxnType, note: string | null): Counterparty {
  // Split 14: the other side of a card purchase is an outside merchant we know only by the
  // name the network sent, which 14 writes into the header's note.
  if (txnType === 'card_purchase') {
    return { kind: 'card', id: 'card', handle: null, displayName: note ?? 'Card purchase' };
  }
  // Split 16: a chargeback and a representment carry the disputed purchase's merchant name.
  if (txnType === 'card_chargeback' || txnType === 'card_representment') {
    const fallback = txnType === 'card_chargeback' ? 'Card chargeback' : 'Card representment';
    return { kind: 'card', id: 'card', handle: null, displayName: note ?? fallback };
  }
  const kind = txnType === 'topup' || txnType === 'withdrawal' ? 'bank' : 'system';
  return { kind, id: kind, handle: null, displayName: kind === 'bank' ? 'Bank transfer' : 'System' };
}

function counterpartyFor(
  e: NormalizedTxnEvent,
  self: NormalizedParty,
  txnType: TxnType,
): Counterparty {
  const other = e.parties.find(
    (p) => USER_FACING_KINDS.has(p.accountKind) && p.accountId !== self.accountId,
  );
  if (other?.ownerId == null) return systemCounterparty(txnType, e.note);
  const display = e.display[other.ownerId];
  return {
    kind: other.accountKind === 'merchant_payout' ? 'merchant' : 'user',
    id: other.ownerId,
    handle: display?.handle ?? null,
    displayName: display?.displayName ?? other.ownerId,
  };
}

export interface ProjectionMiss {
  readonly field: string;
}

/** §7.2's required-envelope gate: name what is missing so the DLQ alarm is actionable. */
export function missingEnvelopeField(e: Partial<NormalizedTxnEvent>): string | null {
  if (typeof e.eventId !== 'string' || e.eventId === '') return 'eventId';
  if (typeof e.eventSeq !== 'number' || !Number.isSafeInteger(e.eventSeq)) return 'eventSeq';
  if (typeof e.occurredAt !== 'string' || Number.isNaN(Date.parse(e.occurredAt))) return 'occurredAt';
  if (typeof e.txnId !== 'string' || !e.txnId.startsWith('txn_')) return 'txnId';
  if (typeof e.refId !== 'string' || e.refId === '') return 'refId';
  if (typeof e.txnType !== 'string') return 'txnType';
  if (typeof e.txnStatus !== 'string') return 'txnStatus';
  if (!Array.isArray(e.parties)) return 'parties';
  for (const p of e.parties) {
    if (!Number.isSafeInteger(p.amountCents)) return 'parties.amountCents';
    if (p.direction !== 'debit' && p.direction !== 'credit') return 'parties.direction';
  }
  return null;
}

/**
 * @param indexedAt stamped by the caller at bulk time — kept a parameter so this stays pure.
 * @param version   index version, 'v1' unless a reindex is running.
 */
export function projectEvent(
  e: NormalizedTxnEvent,
  indexedAt: string,
  version = 'v1',
): readonly TxnDoc[] {
  const missing = missingEnvelopeField(e);
  if (missing !== null) throw new Error(`event ${e.eventId ?? '?'} missing envelope field: ${missing}`);

  const txnType = TYPE_MAP[e.txnType];
  if (txnType === undefined) return []; // fee / unknown-internal: not a user-facing row

  const docs: TxnDoc[] = [];
  for (const party of e.parties) {
    if (!USER_FACING_KINDS.has(party.accountKind) || party.ownerId === null) continue;
    const signed = party.direction === 'credit' ? party.amountCents : -party.amountCents;
    docs.push({
      _id: `${e.txnId}:${party.accountId}`,
      routing: party.accountId,
      version: e.eventSeq,
      index: monthlyIndexName(version, e.occurredAt),
      body: {
        txn_id: e.txnId,
        wallet_id: party.accountId,
        user_id: party.ownerId,
        ref_id: e.refId,
        type: txnType,
        status: e.txnStatus,
        direction: party.direction === 'credit' ? 'in' : 'out',
        amount_cents: signed,
        abs_amount_cents: Math.abs(signed),
        balance_after_cents: null, // ponytail: not derived in v1; running balances live in statements
        currency: 'USD',
        counterparty: (() => {
          const c = counterpartyFor(e, party, txnType);
          return { kind: c.kind, id: c.id, handle: c.handle, display_name: c.displayName };
        })(),
        note: e.note,
        occurred_at: e.occurredAt,
        indexed_at: indexedAt,
        event_seq: e.eventSeq,
      },
    });
  }
  return docs;
}
