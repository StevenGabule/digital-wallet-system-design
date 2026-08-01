/** Split 05 §4 — descriptors and the rank lattice. */
import type { Money } from '@app/core';

export type SagaKind = 'topup' | 'cashout' | 'merchant_payout';
export type SagaStatus =
  | 'created'
  | 'reserved'
  | 'rail_submitted'
  | 'pending_settlement'
  | 'rail_indeterminate'
  | 'compensating'
  | 'settled'
  | 'failed'
  | 'returned'
  | 'needs_operator';

export const TERMINAL_STATUSES: readonly SagaStatus[] = [
  'settled',
  'failed',
  'returned',
  'needs_operator',
];

export interface MoneySaga {
  readonly id: string;
  readonly kind: SagaKind;
  readonly status: SagaStatus;
  readonly rail: 'bank' | 'card';
  readonly initiatorId: string;
  readonly sourceAccountId: string;
  readonly destinationAccountId: string;
  readonly fundingSourceId: string;
  readonly amountCents: Money;
  readonly currency: 'USD';
  readonly refId: string;
  readonly reversalRefId: string | null;
  readonly txnId: string | null;
  readonly holdId: string | null;
  readonly railIdempotencyKey: string;
  readonly railReference: string | null;
  readonly railOutcomeRank: number;
  readonly railReturnCode: string | null;
  readonly attemptCount: number;
  readonly nextAttemptAt: Date | null;
  readonly indeterminateSince: Date | null;
  readonly deadlineAt: Date | null;
  readonly createdAt: Date;
  readonly terminalAt: Date | null;
  /** The originating request's id — §6.1: minted once, never re-minted mid-chain. */
  readonly correlationId: string | null;
}

export type SagaStep =
  | 'reserve'
  | 'submit_rail'
  | 'post_pending'
  | 'settle_entries'
  | 'probe_rail'
  | 'compensate_release'
  | 'compensate_reverse';

export interface StepExecution {
  readonly step: SagaStep;
  readonly attempt: number;
  readonly status: 'started' | 'succeeded' | 'failed';
  readonly requestHash: string;
  readonly errorCode: string | null;
  readonly finishedAt: Date | null;
}

export type NextAction =
  | { kind: 'run'; step: SagaStep }
  | { kind: 'wait'; until: Date }
  | { kind: 'park'; reason: string }
  | { kind: 'done' };

/** §6.6 — out-of-order webhook handling: the saga only moves FORWARD through this lattice. */
export const OUTCOME_RANK: Record<string, number> = {
  'ach.acknowledged': 10,
  'card.authorized': 10,
  'card.captured': 15,
  'ach.settled': 20,
  'card.settled': 20,
  'ach.returned': 30,
  'card.declined': 30,
  'card.chargeback.opened': 30,
};

/** §5.3 — the user-facing projection. Internal escalation is never shown. */
export function publicStatus(status: SagaStatus): 'processing' | 'completed' | 'failed' | 'returned' {
  switch (status) {
    case 'settled':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'returned':
      return 'returned';
    default:
      return 'processing';
  }
}

export const SUBMIT_MAX_ATTEMPTS = 6;
export const SUBMIT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000] as const;
export const PROBE_SCHEDULE_MS = [60_000, 300_000, 900_000, 3_600_000] as const;
export const COMPENSATE_MAX_ATTEMPTS = 5;
export const POST_PENDING_MAX_ATTEMPTS = 5;
export const TOPUP_INDETERMINATE_DEADLINE_MS = 15 * 60_000;
export const CASHOUT_INDETERMINATE_DEADLINE_MS = 24 * 3_600_000;
export const HOLD_EXTEND_MARGIN_MS = 10 * 60_000;
