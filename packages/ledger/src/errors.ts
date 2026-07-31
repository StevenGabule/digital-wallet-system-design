import { AppError } from '@app/core';

/**
 * Spec §4.8's error set. Every class carries a stable `code` that maps **1:1** to a row of
 * §5's HTTP status table, so the edge never translates — it reads `httpStatus` and `code` off
 * the error and serializes them.
 *
 * Two status choices worth knowing before you "fix" them:
 *
 *   - `insufficient_funds` is **422, not 409**. M3 already owns 409 for
 *     `request_still_processing`. A client distinguishing "retry me" from "never retry me"
 *     should not have to parse a body to do it.
 *   - `ledger_unavailable` is **503 and safe to retry with the SAME idempotency key** — it
 *     means the `40001` retries were exhausted, so nothing committed.
 *
 * `AppError`'s contract holds: these messages are client-visible by definition. Never build
 * one from a driver string or a constraint name — that goes in `cause`, which is logged.
 */

/** Base for everything 02 raises, so `err instanceof LedgerError` is a usable check. */
export class LedgerError extends AppError {}

// ── Posting shape (§4.3). Caller bugs, all 422 — no retry will help. ──────────────────────

export class UnbalancedPostingError extends LedgerError {
  constructor(details?: Record<string, unknown>) {
    super({
      code: 'unbalanced_posting',
      httpStatus: 422,
      message: 'the legs of a posting must sum to zero',
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class InvalidAmountError extends LedgerError {
  constructor(message = 'every leg amount must be a positive integer number of cents', details?: Record<string, unknown>) {
    super({
      code: 'invalid_amount',
      httpStatus: 422,
      message,
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class CurrencyMismatchError extends LedgerError {
  constructor(details?: Record<string, unknown>) {
    // Cross-currency is not "unsupported" — it is rejected. The alternative is a silently
    // wrong exchange at 1:1.
    super({
      code: 'currency_mismatch',
      httpStatus: 422,
      message: 'every account in a posting must share one currency',
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class DuplicateLegError extends LedgerError {
  constructor(details?: Record<string, unknown>) {
    super({
      code: 'duplicate_leg',
      httpStatus: 422,
      message: 'an account may not appear twice with the same direction and state',
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class RefIdAlreadyPostedError extends LedgerError {
  constructor(refId: string) {
    // A refId is a caller-chosen causality key, so a second posting of one is a caller bug,
    // not a retry. Retries are M3's job and live one layer up.
    super({
      code: 'ref_id_already_posted',
      httpStatus: 422,
      message: 'this refId has already been posted',
      details: { refId },
    });
  }
}

// ── Accounts ──────────────────────────────────────────────────────────────────────────────

export class AccountNotFoundError extends LedgerError {
  constructor(details?: Record<string, unknown>) {
    super({
      code: 'account_not_found',
      httpStatus: 404,
      message: 'account not found',
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class AccountNotActiveError extends LedgerError {
  constructor(details?: Record<string, unknown>) {
    super({
      code: 'account_frozen',
      httpStatus: 403,
      message: 'account is not active',
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class InsufficientFundsError extends LedgerError {
  constructor(details?: Record<string, unknown>) {
    super({
      code: 'insufficient_funds',
      httpStatus: 422,
      message: 'insufficient available balance',
      ...(details !== undefined ? { details } : {}),
    });
  }
}

// ── Transaction discipline ────────────────────────────────────────────────────────────────

export class NotInSerializableTransactionError extends LedgerError {
  constructor() {
    // A 500, not a 4xx: no client input causes this. It is a programming error in a caller
    // that opened the transaction at the wrong isolation, and it is the bug this split
    // exists to prevent.
    super({
      code: 'not_in_serializable_transaction',
      httpStatus: 500,
      message: 'postEntries must run inside withTransaction(fn, { isolation: "serializable" })',
    });
  }
}

export class SerializationRetriesExhaustedError extends LedgerError {
  constructor(attempts: number, cause?: unknown) {
    super({
      code: 'ledger_unavailable',
      httpStatus: 503,
      message: 'the ledger is busy; retry with the same idempotency key',
      details: { attempts },
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

// ── Holds (§4.4, §6.7) ────────────────────────────────────────────────────────────────────

export class HoldNotFoundError extends LedgerError {
  constructor(holdId: string) {
    super({
      code: 'hold_not_found',
      httpStatus: 404,
      message: 'hold not found',
      details: { holdId },
    });
  }
}

export class HoldNotPendingError extends LedgerError {
  /** `state` is the signal 05 branches on: a swept hold means compensate, not retry. */
  constructor(holdId: string, state: string) {
    super({
      code: 'hold_not_pending',
      httpStatus: 409,
      message: 'hold is no longer pending',
      details: { holdId, state },
    });
  }
}

export class HoldExpiredError extends LedgerError {
  constructor(message = 'expiresAt must be in the future and no more than 7 days out') {
    // The bound exists so a caller's arithmetic bug cannot park a user's money indefinitely.
    super({ code: 'hold_expired', httpStatus: 422, message });
  }
}

// ── Transfer edge (§5.1) ──────────────────────────────────────────────────────────────────

export class RecipientNotFoundError extends LedgerError {
  constructor() {
    // Deliberately detail-free: echoing which selector missed lets an attacker enumerate
    // handles and phone numbers.
    super({
      code: 'recipient_not_found',
      httpStatus: 404,
      message: 'recipient not found',
    });
  }
}

export class SelfTransferError extends LedgerError {
  constructor() {
    super({
      code: 'self_transfer_not_allowed',
      httpStatus: 422,
      message: 'cannot transfer to your own wallet',
    });
  }
}

export class InvalidQrPayloadError extends LedgerError {
  constructor(message = 'QR payload is invalid or expired') {
    super({ code: 'invalid_qr_payload', httpStatus: 422, message });
  }
}

export class QrAmountMismatchError extends LedgerError {
  constructor() {
    super({
      code: 'qr_amount_mismatch',
      httpStatus: 422,
      message: 'the QR payload carries an amount that disagrees with the request',
    });
  }
}

export class AmountOutOfRangeError extends LedgerError {
  constructor(details?: Record<string, unknown>) {
    super({
      code: 'amount_out_of_range',
      httpStatus: 422,
      message: 'amountCents is outside the permitted range',
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class ForbiddenWalletError extends LedgerError {
  constructor() {
    super({
      code: 'forbidden_wallet',
      httpStatus: 403,
      message: 'that wallet does not belong to you',
    });
  }
}

// ── Risk seam (§4.6) ──────────────────────────────────────────────────────────────────────

export class RiskBlockedError extends LedgerError {
  constructor(reason?: string) {
    super({
      // Split 06's call contract 4 (binding on 02): the gate's reason IS the error code —
      // its vocabulary is closed (§6.1/§6.6), so clients can branch on it. `risk_blocked`
      // remains the fallback for a reasonless block.
      code: reason ?? 'risk_blocked',
      httpStatus: 403,
      message: 'this transfer was blocked',
    });
  }
}

export class RiskUnavailableError extends LedgerError {
  constructor() {
    // Fail CLOSED. A value-banded fail-open belongs in 06's implementation returning
    // `allow`, never in 02 reinterpreting a timeout.
    super({
      code: 'risk_unavailable',
      httpStatus: 503,
      message: 'risk assessment is unavailable',
    });
  }
}
