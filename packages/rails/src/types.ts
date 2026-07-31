/** Split 04 §4.2/§4.7 — the shared rail vocabulary. */
import { AppError } from '@app/core';
import type { Money } from '@app/core';
import type { Tx } from '@app/db';

export type FundingSourceId = string;
export type RailOpId = string;

export type NachaReturnCode = 'R01' | 'R02' | 'R03' | 'R07' | 'R10';

export const NACHA_RETURN_CODES = {
  R01: { reason: 'Insufficient funds', deadlineBankDays: 2, retryable: true },
  R02: { reason: 'Account closed', deadlineBankDays: 2, retryable: false },
  R03: { reason: 'No account / unable to locate account', deadlineBankDays: 2, retryable: false },
  R07: { reason: 'Authorization revoked by customer', deadlineBankDays: 60, retryable: false },
  R10: { reason: 'Customer advises unauthorized', deadlineBankDays: 60, retryable: false },
} as const;

export type RailOpStatus =
  | 'created'
  | 'submitted'
  | 'submitted_unknown'
  | 'authorized'
  | 'declined'
  | 'captured'
  | 'settled'
  | 'returned'
  | 'charged_back'
  | 'failed'
  | 'voided'
  | 'canceled';

export type CardDeclineCode =
  | 'do_not_honor'
  | 'insufficient_funds'
  | 'expired_card'
  | 'incorrect_cvc'
  | 'lost_card'
  | 'stolen_card'
  | 'pickup_card'
  | 'processing_error';

export type CardChargebackReason = '10.4' | '12.5' | '13.1' | '13.7';

export interface RailOperation {
  id: RailOpId;
  rail: 'bank' | 'card';
  kind: 'ach_debit' | 'ach_credit' | 'micro_deposit' | 'card_auth' | 'card_capture' | 'card_refund';
  fundingSourceId: FundingSourceId;
  userId: string;
  refId: string | null;
  amount: Money;
  status: RailOpStatus;
  last4: string;
  traceNumber: string | null;
  networkReferenceId: string | null;
  effectiveDate: string | null;
  expectedSettlementDate: string | null;
  returnCode: NachaReturnCode | null;
  chargebackReasonCode: CardChargebackReason | null;
  submittedAt: Date | null;
  settledAt: Date | null;
}

export class RailTimeoutError extends AppError {
  readonly railOpId: RailOpId;

  constructor(railOpId: RailOpId) {
    super({
      code: 'rail_timeout',
      httpStatus: 503,
      message: 'the rail did not answer; the operation state is unknown',
    });
    this.railOpId = railOpId;
  }
}

export class RailRejectedError extends AppError {
  readonly retryable: boolean;

  constructor(code: string, retryable: boolean) {
    super({ code, httpStatus: 422, message: 'the rail rejected this operation' });
    this.retryable = retryable;
  }
}

export class RailUnavailableError extends AppError {
  constructor(cause?: unknown) {
    super({
      code: 'rail_unavailable',
      httpStatus: 503,
      message: 'the rail is temporarily unavailable',
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

// ── Requests (§4.3/§4.4) ──────────────────────────────────────────────────────────────────

export interface AchRequest {
  railIdempotencyKey: string;
  fundingSourceId: FundingSourceId;
  userId: string;
  refId: string;
  amount: Money;
  secCode: 'PPD' | 'WEB' | 'CCD';
  descriptor: string;
}

export interface BankAccountRef {
  providerToken: string;
  institutionName: string;
  rdfiRouting: string;
  accountType: 'checking' | 'savings';
  last4: string;
  instantlyVerified: boolean;
}

export interface BankRail {
  debit(tx: Tx, req: AchRequest): Promise<RailOperation>;
  credit(tx: Tx, req: AchRequest): Promise<RailOperation>;
  exchangeLinkToken(req: { userId: string; linkToken: string }): Promise<BankAccountRef>;
  initiateMicroDeposits(
    tx: Tx,
    req: { fundingSourceId: FundingSourceId; userId: string },
  ): Promise<RailOperation>;
  getOperation(railOpId: RailOpId): Promise<RailOperation | null>;
  cancel(tx: Tx, railOpId: RailOpId): Promise<boolean>;
  generateReturnFile(businessDate: string): Promise<SettlementFileRef>;
  generateSettlementReport(businessDate: string): Promise<SettlementFileRef>;
}

export interface CardAuthRequest {
  railIdempotencyKey: string;
  fundingSourceId: FundingSourceId;
  userId: string;
  refId: string;
  amount: Money;
  descriptor: string;
}

export interface CardRef {
  providerToken: string;
  brand: 'visa' | 'mastercard' | 'amex' | 'discover';
  last4: string;
  expMonth: number;
  expYear: number;
}

export interface CardRail {
  exchangeProcessorToken(req: { userId: string; processorToken: string }): Promise<CardRef>;
  authorize(tx: Tx, req: CardAuthRequest): Promise<RailOperation>;
  capture(
    tx: Tx,
    req: { railIdempotencyKey: string; railOpId: RailOpId; amount: Money },
  ): Promise<RailOperation>;
  voidAuthorization(tx: Tx, railOpId: RailOpId): Promise<RailOperation>;
  refund(
    tx: Tx,
    req: { railIdempotencyKey: string; railOpId: RailOpId; amount: Money; refId: string },
  ): Promise<RailOperation>;
  getOperation(railOpId: RailOpId): Promise<RailOperation | null>;
  generateSettlementReport(businessDate: string): Promise<SettlementFileRef>;
}

// ── Settlement files (§4.6) ───────────────────────────────────────────────────────────────

export interface SettlementFileRef {
  id: string;
  rail: 'bank' | 'card';
  fileType: 'nacha_return' | 'ach_settlement' | 'card_settlement';
  businessDate: string;
  sequence: number;
  bucket: string;
  key: string;
  recordCount: number;
  sha256: string;
  sealedAt: Date;
}

// ── Webhook payloads (§4.7) — 05 consumes these shapes ────────────────────────────────────

export interface AchSettlementWebhook {
  eventId: string;
  eventType: 'ach.settled' | 'ach.returned' | 'ach.failed';
  occurredAt: string;
  railOpId: string;
  traceNumber: string;
  amountCents: number;
  effectiveDate: string;
  settlementDate: string | null;
  returnCode: NachaReturnCode | null;
  returnReason: string | null;
}

export interface CardNetworkWebhook {
  eventId: string;
  eventType:
    | 'card.authorized'
    | 'card.declined'
    | 'card.captured'
    | 'card.settled'
    | 'card.refunded'
    | 'card.chargeback';
  occurredAt: string;
  railOpId: string;
  networkReferenceId: string;
  amountCents: number;
  authCode: string | null;
  declineCode: CardDeclineCode | null;
  chargebackReasonCode: CardChargebackReason | null;
  originalNetworkReferenceId: string | null;
}

// ── Funding source projection ─────────────────────────────────────────────────────────────

export interface FundingSource {
  id: FundingSourceId;
  userId: string;
  kind: 'bank' | 'card';
  brand: string | null;
  institutionName: string | null;
  accountType: 'checking' | 'savings' | null;
  last4: string;
  expMonth: number | null;
  expYear: number | null;
  status: 'pending_verification' | 'active' | 'verification_failed' | 'suspended' | 'unlinked';
  verificationMethod: 'none' | 'instant' | 'micro_deposit';
  createdAt: Date;
}

export class FundingSourceNotUsableError extends AppError {
  readonly reason:
    | 'not_found'
    | 'not_owned'
    | 'pending_verification'
    | 'verification_failed'
    | 'suspended'
    | 'unlinked';

  constructor(
    reason: FundingSourceNotUsableError['reason'],
  ) {
    super({
      code: reason === 'not_found' || reason === 'not_owned' ? 'funding_source_not_found' : `funding_source_${reason}`,
      httpStatus: reason === 'not_found' || reason === 'not_owned' ? 404 : 409,
      message: 'this funding source cannot be used',
    });
    this.reason = reason;
  }
}
