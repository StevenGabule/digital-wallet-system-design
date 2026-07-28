import { describe, expect, it } from 'vitest';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  toErrorBody,
  UnauthenticatedError,
  ValidationError,
} from '../src/index.ts';

const CID = 'cor_abc123';

describe('AppError family', () => {
  it('carries code, httpStatus, details and cause', () => {
    const cause = new Error('driver blew up');
    const e = new AppError({
      code: 'weird',
      httpStatus: 418,
      message: 'teapot',
      details: { a: 1 },
      cause,
    });
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('weird');
    expect(e.httpStatus).toBe(418);
    expect(e.details).toEqual({ a: 1 });
    expect(e.cause).toBe(cause);
    expect(e.name).toBe('AppError');
  });

  it('omits details entirely when not supplied (exactOptionalPropertyTypes)', () => {
    const e = new AppError({ code: 'x', httpStatus: 400, message: 'm' });
    expect(e.details).toBeUndefined();
  });

  it.each([
    [new ValidationError('bad'), 400, 'invalid_request', 'ValidationError'],
    [new UnauthenticatedError('nope'), 401, 'unauthenticated', 'UnauthenticatedError'],
    [new ForbiddenError('nope'), 403, 'forbidden', 'ForbiddenError'],
    [new NotFoundError('gone'), 404, 'not_found', 'NotFoundError'],
  ])('%s maps to its fixed status/code', (e, status, code, name) => {
    expect(e).toBeInstanceOf(AppError);
    expect((e as AppError).httpStatus).toBe(status);
    expect((e as AppError).code).toBe(code);
    expect((e as AppError).name).toBe(name);
  });

  it('ConflictError takes its code from the caller', () => {
    const e = new ConflictError('wallet_frozen', 'frozen');
    expect(e.httpStatus).toBe(409);
    expect(e.code).toBe('wallet_frozen');
  });
});

describe('toErrorBody (§12.13)', () => {
  it('exposes the real message for httpStatus < 500', () => {
    const body = toErrorBody(new ValidationError('amount must be positive'), CID);
    expect(body).toEqual({
      error: { code: 'invalid_request', message: 'amount must be positive', correlationId: CID },
    });
  });

  it('includes details when present and status < 500', () => {
    const body = toErrorBody(new ValidationError('bad', { field: 'amount' }), CID);
    expect(body.error.details).toEqual({ field: 'amount' });
  });

  it('replaces the message with a fixed generic one for ANY error with httpStatus >= 500', () => {
    const leaky = new AppError({
      code: 'tx_rolled_back',
      httpStatus: 500,
      message: 'duplicate key value violates unique constraint "wallets_pkey"',
      details: { constraint: 'wallets_pkey' },
    });
    const body = toErrorBody(leaky, CID);
    expect(body.error.code).toBe('tx_rolled_back');
    expect(body.error.message).not.toContain('wallets_pkey');
    expect(body.error.message).not.toContain('duplicate key');
    expect(body.error.details).toBeUndefined();
    expect(body.error.correlationId).toBe(CID);
  });

  it('never leaks the cause text of a 5xx', () => {
    const e = new AppError({
      code: 'tx_in_doubt',
      httpStatus: 503,
      message: 'in doubt',
      cause: new Error('connection terminated: relation "ledger_entries" does not exist'),
    });
    expect(JSON.stringify(toErrorBody(e, CID))).not.toContain('ledger_entries');
  });

  it('maps an unknown throw to 500 / internal_error with the generic message', () => {
    const body = toErrorBody(new Error('kaboom in pg driver'), CID);
    expect(body.error.code).toBe('internal_error');
    expect(body.error.message).not.toContain('kaboom');
    expect(body.error.correlationId).toBe(CID);
  });

  it('maps a non-Error throw to 500 / internal_error', () => {
    const body = toErrorBody('a bare string', CID);
    expect(body.error.code).toBe('internal_error');
    expect(body.error.message).not.toContain('bare string');
  });

  it('uses the same generic message for every 5xx', () => {
    const a = toErrorBody(new AppError({ code: 'x', httpStatus: 500, message: 'a' }), CID);
    const b = toErrorBody(new AppError({ code: 'y', httpStatus: 599, message: 'b' }), CID);
    expect(a.error.message).toBe(b.error.message);
  });
});
