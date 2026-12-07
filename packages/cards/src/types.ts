/** Split 14 §3–§6 — the card issuing vocabulary. */
import { AppError } from '@app/core';

export type CardForm = 'virtual' | 'physical';
export type CardStatus = 'inactive' | 'active' | 'frozen' | 'canceled';
export type CancelReason = 'lost' | 'stolen' | 'user_request';
export type BlockableCategory = 'gambling' | 'crypto' | 'adult';
export const BLOCKABLE_CATEGORIES: readonly BlockableCategory[] = ['gambling', 'crypto', 'adult'];

/** §2: program caps. */
export const MAX_LIVE_CARDS = 5;
/** §3.2: control bounds — the CHECKs in 0026 say the same. */
export const DEFAULT_PER_TXN_LIMIT_CENTS = 250_000;
export const DEFAULT_DAILY_LIMIT_CENTS = 500_000;
export const MAX_PER_TXN_LIMIT_CENTS = 1_000_000;
export const MAX_DAILY_LIMIT_CENTS = 2_000_000;
/** §6.6: an authorization's reservation lives as long as 02 lets any hold live. */
export const AUTHORIZATION_VALIDITY_DAYS = 7;

export interface SpendingControls {
  perTransactionLimitCents: number;
  dailyLimitCents: number;
  blockedCategories: BlockableCategory[];
}

export interface Card {
  id: string;
  userId: string;
  walletAccountId: string;
  form: CardForm;
  status: CardStatus;
  brand: 'visa' | 'mastercard';
  last4: string;
  expMonth: number;
  expYear: number;
  controls: SpendingControls;
  cancelReason: CancelReason | null;
  activatedAt: Date | null;
  canceledAt: Date | null;
  createdAt: Date;
}

/** §6.3 — every code a decision can return. The first sixteen are storable on a row. */
export type DeclineReason =
  | 'card_not_found'
  | 'card_inactive'
  | 'card_frozen'
  | 'card_canceled'
  | 'card_expired'
  | 'currency_not_supported'
  | 'invalid_amount'
  | 'kyc_not_approved'
  | 'account_frozen'
  | 'account_closed'
  | 'system_read_only'
  | 'merchant_category_blocked'
  | 'exceeds_transaction_limit'
  | 'exceeds_daily_limit'
  | 'risk_blocked'
  | 'risk_unavailable'
  | 'insufficient_funds'
  | 'authorization_not_open';

export type AuthorizationStatus = 'approved' | 'declined' | 'reversed' | 'expired' | 'closed';

export interface CardAuthorization {
  id: string;
  cardId: string;
  networkAuthId: string;
  status: AuthorizationStatus;
  declineReason: DeclineReason | null;
  requestedCents: number;
  approvedCents: number;
  capturedCents: number;
  holdId: string | null;
  merchantName: string;
  merchantMcc: string;
  merchantCountry: string | null;
  expiresAt: Date | null;
  createdAt: Date;
}

// ── The issuer processor (§4) ───────────────────────────────────────────────────────────────

export interface ProvisionedCard {
  /** A `token_ref` — the only handle we ever hold on the card. */
  processorToken: string;
  brand: 'visa' | 'mastercard';
  last4: string;
  expMonth: number;
  expYear: number;
}

/**
 * Outbound only. Inbound traffic (authorizations, clearings, refunds) arrives as signed
 * webhooks — the processor asks, we decide. Idempotent on `cardId`: a retried provision of
 * the same id returns the same card.
 */
export interface CardIssuingProcessor {
  provisionCard(req: { cardId: string; userId: string; form: CardForm }): Promise<ProvisionedCard>;
  /**
   * Split 16 §4: file an issuer chargeback with the network. Idempotent on `chargebackId`: a
   * re-drive after a lost answer gets the same answer. Throws when the processor cannot be
   * reached; the caller leaves the chargeback `approved` for the tick to file.
   */
  fileChargeback(req: FileChargebackRequest): Promise<FileChargebackAnswer>;
}

// ── Split 16: issuer chargebacks ────────────────────────────────────────────────────────────

export const CHARGEBACK_REASONS = [
  'fraud', 'not_received', 'not_as_described', 'duplicate', 'incorrect_amount', 'credit_not_processed',
] as const;
export type ChargebackReason = (typeof CHARGEBACK_REASONS)[number];

export type ChargebackStatus =
  | 'pending_approval' | 'approved' | 'filed' | 'represented'
  | 'rejected' | 'network_declined' | 'expired';

export interface FileChargebackRequest {
  chargebackId: string;
  /** The capture's network id. */
  disputedNetworkTxnId: string;
  amountCents: number;
  reason: ChargebackReason;
  evidence: { evidenceId: string; sha256: string; contentType: string }[];
}

export type FileChargebackAnswer =
  | { accepted: true; networkCaseId: string; networkTxnId: string; respondByAt: string | null }
  | { accepted: false; declineReason: string };

export interface CardChargeback {
  id: string;
  disputeId: string;
  captureTxnId: string;
  cardId: string;
  userId: string;
  amountCents: number;
  reason: ChargebackReason;
  status: ChargebackStatus;
  requiresApproval: boolean;
  requestedByAgentId: string;
  approvedByAgentId: string | null;
  approvedAt: Date | null;
  rejectedReason: string | null;
  declineReason: string | null;
  expiresAt: Date;
  networkCaseId: string | null;
  filedAt: Date | null;
  respondByAt: Date | null;
  chargebackCardTxnId: string | null;
  representmentCardTxnId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// ── Inbound network messages (§5, §6.2–§6.6) ──────────────────────────────────────────────

interface MessageBase {
  eventId: string;
  occurredAt?: string;
  cardToken: string;
}

export interface MerchantFields {
  merchantName: string;
  merchantMcc: string;
  merchantCountry?: string | null;
}

export interface AuthorizationRequestMessage extends MessageBase, MerchantFields {
  type: 'authorization.request';
  authorizationId: string;
  amountCents: number;
  currency: string;
}

export interface IncrementalAuthorizationMessage extends MessageBase {
  type: 'authorization.incremental';
  authorizationId: string;
  /** The INCREMENT, not the new total. */
  amountCents: number;
  currency: string;
}

export interface ReversalMessage extends MessageBase {
  type: 'authorization.reversal';
  authorizationId: string;
  /** Amount released; absent (or ≥ the open remainder) means everything still open. */
  amountCents?: number | null;
}

export interface ClearingMessage extends MessageBase, MerchantFields {
  type: 'clearing';
  clearingId: string;
  authorizationId: string | null;
  amountCents: number;
  currency: string;
  /** false ⇒ more clearings may follow against the same authorization (split shipment). */
  final: boolean;
}

export interface RefundMessage extends MessageBase, MerchantFields {
  type: 'refund';
  refundId: string;
  authorizationId?: string | null;
  amountCents: number;
  currency: string;
}

/** Split 16 §4: the merchant's answer to a filed chargeback, taking money back. */
export interface RepresentmentMessage extends MessageBase {
  type: 'chargeback.representment';
  networkCaseId: string;
  disputedNetworkTxnId: string;
  networkTxnId: string;
  amountCents: number;
  reasonCode: string;
}

export type NetworkMessage =
  | AuthorizationRequestMessage
  | IncrementalAuthorizationMessage
  | ReversalMessage
  | ClearingMessage
  | RefundMessage
  | RepresentmentMessage;

export type NetworkMessageType = NetworkMessage['type'];

/** The webhook response body — stored verbatim in `card_network_events.outcome`. */
export type NetworkResponse =
  | {
      type: 'authorization.request' | 'authorization.incremental';
      approved: true;
      declineReason: null;
      authorizationId: string;
      approvedAmountCents: number;
    }
  | {
      type: 'authorization.request' | 'authorization.incremental';
      approved: false;
      declineReason: DeclineReason;
      authorizationId: string | null;
      approvedAmountCents: number;
    }
  | {
      type: 'authorization.reversal' | 'clearing' | 'refund';
      received: true;
      outcome:
        | 'released'
        | 'partially_released'
        | 'ignored'
        | 'captured'
        | 'force_captured'
        | 'duplicate_clearing'
        | 'refunded'
        | 'duplicate_refund';
      cardTransactionId: string | null;
    }
  | {
      type: 'chargeback.representment';
      received: true;
      outcome: 'represented' | 'duplicate_representment' | 'ignored';
      cardTransactionId: string | null;
    };

// ── Errors ──────────────────────────────────────────────────────────────────────────────────

/**
 * §6.2 / plan D7 — a decline is THROWN so `withTransaction` rolls back every write the decision
 * made, then recorded in a second transaction. An AppError so `withTransaction` passes it
 * through untouched instead of wrapping it; it never reaches HTTP.
 */
export class CardDecline extends AppError {
  readonly reason: DeclineReason;

  constructor(reason: DeclineReason) {
    super({ code: 'card_declined', httpStatus: 422, message: `declined: ${reason}` });
    this.reason = reason;
  }
}

export class CardNotFoundError extends AppError {
  constructor() {
    super({ code: 'card_not_found', httpStatus: 404, message: 'no such card' });
  }
}

export class CardStateError extends AppError {
  constructor(code: string, message: string) {
    super({ code, httpStatus: 409, message });
  }
}

export class CardProcessorUnavailableError extends AppError {
  constructor(cause?: unknown) {
    super({
      code: 'card_processor_unavailable',
      httpStatus: 503,
      message: 'the card processor is temporarily unavailable; nothing was issued',
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export class SystemReadOnlyForCardsError extends AppError {
  constructor(cause?: unknown) {
    super({
      code: 'system_read_only',
      httpStatus: 503,
      message: 'the system is degraded; retry this network message later',
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}
