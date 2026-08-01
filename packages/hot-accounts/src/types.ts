import type { Money } from '@app/core';
import type { Leg } from '@app/ledger';

export type HotState = 'cold' | 'hot' | 'draining';

/** Exactly 02's `transactions` row, as data — what a queued consumer can write for the caller. */
export interface TransactionHeader {
  transactionId: string; // txn_*, minted by the caller
  type: 'p2p_transfer' | 'merchant_payment' | 'refund' | 'adjustment';
  initiatorId: string;
  counterpartyId: string | null;
  amountCents: Money;
  currency: 'USD';
  note: string | null;
}

export interface RoutedPosting {
  refId: string; // ref_*, minted by the caller
  legs: readonly Leg[];
  header: TransactionHeader | null;
  events: readonly { type: string; aggregateId: string; payload: unknown }[];
  principalId: string;
  /**
   * Plan D6: names the finalizer `services/hot-accounts` wires at its composition root
   * (07's queued capture). Absent ⇒ generic posting. The stored envelope already needs a
   * `kind` for §6.5's drain marker, so this is the field made visible, not a new concept.
   */
  kind?: string;
}

export type RoutedResult =
  | {
      outcome: 'posted';
      refId: string;
      balances: Record<string, { availableCents: Money; pendingCents: Money }>;
    }
  | { outcome: 'queued'; hotWriteId: string; refId: string; transactionId: string | null };

/** The `hot_writes.posting` JSONB — the declared unit of work, verbatim. */
export interface StoredPosting {
  kind: string; // 'generic' | 'drain_marker' | a registered finalizer kind
  legs: readonly Leg[];
  header: TransactionHeader | null;
  events: readonly { type: string; aggregateId: string; payload: unknown }[];
}

export interface HotWriteRow {
  id: string;
  ref_id: string;
  message_group_id: string;
  account_ids: string[];
  posting: StoredPosting;
  state: 'queued' | 'posted' | 'failed';
  principal_id: string;
  correlation_id: string;
  transaction_id: string | null;
  failure_code: string | null;
  created_at: Date;
  enqueued_at: Date | null;
  resolved_at: Date | null;
}

export interface HotAccountView {
  accountId: string;
  state: HotState;
  reason: 'manual' | 'auto_contention';
  actorId: string | null;
  note: string | null;
  promotedAt: string | null;
  drainStartedAt: string | null;
  queuedDepth: number;
  oldestQueuedAgeMs: number | null;
}
