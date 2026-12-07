/** Split 09 §4.1 — the public shapes. */

export type TxnType =
  | 'transfer' | 'topup' | 'withdrawal' | 'payment' | 'refund'
  | 'reversal' | 'request_settlement' | 'adjustment'
  | 'card_purchase' // split 14 (plan D9)
  | 'card_chargeback' | 'card_representment'; // split 16 (plan D18)

export type TxnStatus = 'pending' | 'completed' | 'failed' | 'reversed';
export type TxnDirection = 'in' | 'out';

export interface Counterparty {
  readonly kind: 'user' | 'merchant' | 'bank' | 'card' | 'system';
  readonly id: string;
  readonly handle: string | null;
  readonly displayName: string;
}

/** One row as the user sees it. Exactly the shape returned by the HTTP layer. */
export interface HistoryItem {
  readonly txnId: string;
  readonly refId: string;
  readonly type: TxnType;
  readonly status: TxnStatus;
  readonly direction: TxnDirection;
  /** Signed, from this wallet's point of view. Negative = money left. Integer cents. */
  readonly amountCents: number;
  readonly currency: 'USD';
  readonly balanceAfterCents: number | null;
  readonly counterparty: Counterparty;
  readonly note: string | null;
  readonly occurredAt: string;
}

export interface HistoryFilters {
  readonly from?: string;
  readonly to?: string;
  readonly types?: readonly TxnType[];
  readonly statuses?: readonly TxnStatus[];
  readonly direction?: TxnDirection;
  readonly counterpartyHandle?: string;
  readonly minAmountCents?: number;
  readonly maxAmountCents?: number;
  readonly q?: string;
}

export interface HistoryMeta {
  readonly indexLagSeconds: number | null;
  readonly degraded: boolean;
  readonly stale: boolean;
  readonly asOf: string;
}

export interface HistoryPage {
  readonly items: readonly HistoryItem[];
  readonly nextCursor: string | null;
  readonly meta: HistoryMeta;
}

// ── the normalized envelope projectEvent consumes (plan D2) ───────────────────────────────

/** One ledger leg with its account's identity resolved (enrichment's output). */
export interface NormalizedParty {
  readonly accountId: string;
  /** 02's accounts.kind — user_wallet / merchant_payout are user-facing, the rest internal. */
  readonly accountKind: string;
  readonly ownerId: string | null;
  readonly direction: 'debit' | 'credit';
  readonly amountCents: number;
}

export interface PartyDisplay {
  readonly kind: 'user' | 'merchant';
  readonly handle: string | null;
  readonly displayName: string;
}

export interface NormalizedTxnEvent {
  readonly eventId: string;
  readonly eventSeq: number;
  readonly occurredAt: string;
  readonly txnId: string;
  readonly refId: string;
  /** 02's transaction_type enum value. */
  readonly txnType: string;
  /** 02's transaction_status enum value — the header's CURRENT state at enrichment time. */
  readonly txnStatus: TxnStatus;
  readonly note: string | null;
  readonly parties: readonly NormalizedParty[];
  /** ownerId → display, for every user-facing party. */
  readonly display: Readonly<Record<string, PartyDisplay>>;
}

export interface TxnDoc {
  readonly _id: string;
  readonly routing: string;
  readonly version: number;
  readonly index: string;
  readonly body: Record<string, unknown>;
}
