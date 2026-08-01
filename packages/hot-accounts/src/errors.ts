import { AppError } from '@app/core';

/** §5: 404 for an unknown id OR a third party's row — a 403 is an enumeration oracle. */
export class HotWriteNotFoundError extends AppError {
  constructor() {
    super({ code: 'hot_write_not_found', httpStatus: 404, message: 'hot write not found' });
  }
}

export class AccountAlreadyHotError extends AppError {
  constructor(accountId: string) {
    super({
      code: 'account_already_hot',
      httpStatus: 409,
      message: 'account is already hot',
      details: { accountId },
    });
  }
}

export class AccountNotHotError extends AppError {
  constructor(accountId: string) {
    super({
      code: 'account_not_hot',
      httpStatus: 404,
      message: 'account is not hot',
      details: { accountId },
    });
  }
}

export class DemotionInProgressError extends AppError {
  constructor(accountId: string) {
    super({
      code: 'demotion_in_progress',
      httpStatus: 409,
      message: 'a demotion is already draining this account',
      details: { accountId },
    });
  }
}

export class HotAccountLimitReachedError extends AppError {
  constructor(limit: number) {
    super({
      code: 'hot_account_limit_reached',
      httpStatus: 422,
      message: 'the hot account cap is reached; promotion serializes an account (§6.5)',
      details: { limit },
    });
  }
}

/** The `hot_writes` row could not be committed — nothing was accepted, safe to retry. */
export class HotQueueUnavailableError extends AppError {
  constructor(cause?: unknown) {
    super({
      code: 'hot_queue_unavailable',
      httpStatus: 503,
      message: 'the hot-write record could not be committed; retry with the same key',
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

/** A caller needing in-transaction work that is not declarable as data (§4). Programmer error. */
export class IneligiblePostingError extends AppError {
  constructor(reason: string) {
    super({ code: 'ineligible_posting', httpStatus: 400, message: reason });
  }
}
