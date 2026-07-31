/**
 * Split 03's error taxonomy. Every class extends `AppError` (plan D1) so 01's error handler
 * produces the envelope; codes are byte-identical to spec §4/§5.
 *
 * §6.7 tipping-off: any sanctions-derived, user-facing message is the generic
 * "we were unable to verify your identity". A user is never told they matched a list.
 */
import { AppError } from '@app/core';
import type { KycStatus, SubjectId } from './types.ts';

export const UNABLE_TO_VERIFY = 'we were unable to verify your identity';

export class KycError extends AppError {}

export class KycNotApprovedError extends KycError {
  declare readonly code: 'kyc_required' | 'kyc_rejected' | 'kyc_suspended';
  readonly subjectId: SubjectId;
  /** Actual status, for the caller's log — never for the response body. */
  readonly status: KycStatus | 'missing';

  constructor(subjectId: SubjectId, status: KycStatus | 'missing') {
    const code =
      status === 'rejected'
        ? 'kyc_rejected'
        : status === 'suspended'
          ? 'kyc_suspended'
          : 'kyc_required';
    super({ code, httpStatus: 403, message: UNABLE_TO_VERIFY });
    this.subjectId = subjectId;
    this.status = status;
  }
}

export class InvalidKycTransitionError extends KycError {
  constructor(details?: Record<string, unknown>) {
    super({
      code: 'invalid_state_transition',
      httpStatus: 409,
      message: 'this operation is not valid in the subject’s current state',
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class SanctionsBlockedError extends KycError {
  declare readonly code: 'sanctions_block';
  readonly screeningId: string;

  constructor(screeningId: string) {
    super({ code: 'sanctions_block', httpStatus: 403, message: UNABLE_TO_VERIFY });
    this.screeningId = screeningId;
  }
}

export class SanctionsReviewRequiredError extends KycError {
  declare readonly code: 'sanctions_review';
  readonly reviewId: string;

  constructor(reviewId: string) {
    super({ code: 'sanctions_review', httpStatus: 403, message: UNABLE_TO_VERIFY });
    this.reviewId = reviewId;
  }
}

export class ScreeningUnavailableError extends KycError {
  constructor(cause?: unknown) {
    super({
      code: 'screening_unavailable',
      httpStatus: 503,
      message: 'screening is temporarily unavailable; retry with the same idempotency key',
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export class KycProviderUnavailableError extends KycError {
  constructor(cause?: unknown) {
    super({
      code: 'kyc_provider_unavailable',
      httpStatus: 503,
      message: 'identity verification is temporarily unavailable',
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export class KycProviderTimeoutError extends KycError {
  constructor() {
    super({
      code: 'kyc_provider_timeout',
      httpStatus: 503,
      message: 'identity verification is temporarily unavailable',
    });
  }
}

export class EncryptionUnavailableError extends KycError {
  constructor(cause?: unknown) {
    super({
      code: 'encryption_unavailable',
      httpStatus: 503,
      message: 'secure storage is temporarily unavailable',
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export class DuplicateGovernmentIdError extends KycError {
  constructor() {
    super({
      code: 'duplicate_government_id',
      httpStatus: 422,
      message: UNABLE_TO_VERIFY,
    });
  }
}

/** §5: the failing subject is the counterparty, not the caller. */
export class RecipientKycRequiredError extends KycError {
  readonly recipientId: SubjectId;

  constructor(recipientId: SubjectId) {
    super({
      code: 'recipient_kyc_required',
      httpStatus: 403,
      message: 'the recipient cannot receive payments at this time',
    });
    this.recipientId = recipientId;
  }
}

export class SubjectNotFoundError extends KycError {
  constructor(subjectId: SubjectId) {
    super({
      code: 'subject_not_found',
      httpStatus: 404,
      message: 'no such subject',
      details: { subjectId },
    });
  }
}

export class TooManyKycAttemptsError extends KycError {
  constructor() {
    super({
      code: 'too_many_kyc_attempts',
      httpStatus: 429,
      message: 'the maximum number of verification attempts has been reached',
    });
  }
}
