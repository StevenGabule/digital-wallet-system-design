import { AppError } from '@app/core';
import { describe, expect, it } from 'vitest';
import * as ledger from '../src/index.ts';
import { LedgerError } from '../src/errors.ts';

/**
 * §4.8's codes map **1:1** to §5's HTTP status table. Two guarantees are worth a test rather
 * than a review comment:
 *
 *   1. No code is used twice. A collision silently folds two distinct failures into one
 *      client-visible outcome, and the client cannot tell them apart to decide whether to
 *      retry.
 *   2. Every error is an `AppError`. `@app/http`'s error handler serializes `code` and
 *      `httpStatus` off the error and turns anything else into a bare 500 with a generic
 *      message — so a non-AppError here is a 500 with the failure reason erased.
 */

/** Every exported class that is an error constructor, instantiated with plausible args. */
function instantiateAll(): LedgerError[] {
  return [
    new ledger.UnbalancedPostingError(),
    new ledger.InvalidAmountError(),
    new ledger.CurrencyMismatchError(),
    new ledger.DuplicateLegError(),
    new ledger.RefIdAlreadyPostedError('ref_0123456789abcdef'),
    new ledger.AccountNotFoundError(),
    new ledger.AccountNotActiveError(),
    new ledger.InsufficientFundsError(),
    new ledger.NotInSerializableTransactionError(),
    new ledger.SerializationRetriesExhaustedError(5),
    new ledger.HoldNotFoundError('hld_0123456789abcdef'),
    new ledger.HoldNotPendingError('hld_0123456789abcdef', 'released'),
    new ledger.HoldExpiredError(),
    new ledger.RecipientNotFoundError(),
    new ledger.SelfTransferError(),
    new ledger.InvalidQrPayloadError(),
    new ledger.QrAmountMismatchError(),
    new ledger.AmountOutOfRangeError(),
    new ledger.ForbiddenWalletError(),
    new ledger.RiskBlockedError('velocity'),
    new ledger.RiskUnavailableError(),
  ];
}

describe('§4.8 error set', () => {
  const errors = instantiateAll();

  it('assigns every code exactly once', () => {
    const codes = errors.map((e) => e.code);
    const duplicated = codes.filter((c, i) => codes.indexOf(c) !== i);
    expect(duplicated, `codes used more than once: ${duplicated.join(', ')}`).toEqual([]);
  });

  it('is entirely AppError, so the edge can serialize code and status off the error', () => {
    for (const e of errors) {
      expect(e, e.constructor.name).toBeInstanceOf(AppError);
      expect(e, e.constructor.name).toBeInstanceOf(LedgerError);
      // `name` comes from `new.target.name`; a class that forgot to call super correctly
      // would show up as 'AppError' here and lose its identity in logs.
      expect(e.name).toBe(e.constructor.name);
    }
  });

  it('uses only statuses that appear in §5 table', () => {
    // A 4xx/5xx typo (e.g. 442) reaches the client as an invalid status.
    const permitted = new Set([400, 401, 403, 404, 409, 422, 500, 503]);
    for (const e of errors) {
      expect(permitted.has(e.httpStatus), `${e.constructor.name} -> ${e.httpStatus}`).toBe(true);
    }
  });

  it('pins the two status choices that encode an API decision', () => {
    // 422, not 409: M3 owns 409 for request_still_processing, and a client should not have to
    // parse a body to tell "retry me" from "never retry me".
    expect(new ledger.InsufficientFundsError().httpStatus).toBe(422);
    // 503 and retryable with the SAME key — retries exhausted means nothing committed.
    expect(new ledger.SerializationRetriesExhaustedError(5).httpStatus).toBe(503);
    // Fail closed: a risk timeout is a block, never an allow.
    expect(new ledger.RiskUnavailableError().httpStatus).toBe(503);
  });

  it('keeps recipient lookup failures detail-free', () => {
    // Echoing which selector missed lets an attacker enumerate handles and phone numbers.
    expect(new ledger.RecipientNotFoundError().details).toBeUndefined();
  });

  it('surfaces the hold state 05 branches on', () => {
    // A swept hold means "compensate", not "retry" — 05 cannot decide without the state.
    expect(new ledger.HoldNotPendingError('hld_x', 'released').details).toEqual({
      holdId: 'hld_x',
      state: 'released',
    });
  });
});
