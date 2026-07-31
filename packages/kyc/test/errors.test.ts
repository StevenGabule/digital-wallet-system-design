/**
 * The coverage set is DERIVED from the module's exports (02 Stage A lesson): anything whose
 * prototype chain reaches KycError is covered the moment it is exported, with an ARGS map
 * supplying constructor arguments only where needed.
 */
import { describe, expect, it } from 'vitest';
import { AppError } from '@app/core';
import * as kyc from '../src/index.ts';
import { KycError, UNABLE_TO_VERIFY } from '../src/errors.ts';

type ErrorCtor = new (...args: never[]) => KycError;

const ARGS: Record<string, unknown[]> = {
  KycNotApprovedError: ['usr_x', 'rejected'],
  SanctionsBlockedError: ['scr_x'],
  SanctionsReviewRequiredError: ['kyr_x'],
};

const discovered: [string, ErrorCtor][] = Object.entries(kyc as Record<string, unknown>)
  .filter(
    ([, v]) =>
      typeof v === 'function' &&
      v !== KycError &&
      (v as { prototype?: unknown }).prototype instanceof KycError,
  )
  .map(([n, v]) => [n, v as ErrorCtor]);

describe('error taxonomy', () => {
  it('discovers every exported error class (vacuity guard)', () => {
    expect(discovered.length).toBeGreaterThanOrEqual(9);
    for (const name of ['KycNotApprovedError', 'SanctionsBlockedError', 'ScreeningUnavailableError']) {
      expect(discovered.map(([n]) => n)).toContain(name);
    }
  });

  it('every error is an AppError with a code and an httpStatus', () => {
    for (const [name, Ctor] of discovered) {
      const e = new Ctor(...((ARGS[name] ?? []) as never[]));
      expect(e, name).toBeInstanceOf(AppError);
      expect(e.code, name).toMatch(/^[a-z_]+$/);
      expect([403, 404, 409, 422, 429, 503], name).toContain(e.httpStatus);
    }
  });

  it('no two classes claim the same code', () => {
    const codes = discovered.map(([name, Ctor]) => new Ctor(...((ARGS[name] ?? []) as never[])).code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('sanctions-derived and gate errors carry only the generic message (§6.7)', () => {
    expect(new kyc.KycNotApprovedError('usr_x', 'rejected').message).toBe(UNABLE_TO_VERIFY);
    expect(new kyc.SanctionsBlockedError('scr_x').message).toBe(UNABLE_TO_VERIFY);
    expect(new kyc.SanctionsReviewRequiredError('kyr_x').message).toBe(UNABLE_TO_VERIFY);
    expect(new kyc.DuplicateGovernmentIdError().message).toBe(UNABLE_TO_VERIFY);
  });

  it('KycNotApprovedError maps status to the three documented codes', () => {
    expect(new kyc.KycNotApprovedError('usr_x', 'rejected').code).toBe('kyc_rejected');
    expect(new kyc.KycNotApprovedError('usr_x', 'suspended').code).toBe('kyc_suspended');
    for (const s of ['unverified', 'pending', 'manual_review', 'missing'] as const) {
      expect(new kyc.KycNotApprovedError('usr_x', s).code).toBe('kyc_required');
    }
  });
});
