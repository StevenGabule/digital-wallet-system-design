/** §6.1 — the hard gate, one case per status plus the failure-direction contract. */
import { describe, expect, it } from 'vitest';
import { newId } from '@app/core';
import type { Tx } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { getKycStatus, requireAllKycApproved, requireKycApproved } from '../src/gate.ts';
import { KycNotApprovedError, SubjectNotFoundError } from '../src/errors.ts';
import { seedProfile } from './helpers.ts';

const db = useTestSchema();

describe('requireKycApproved', () => {
  it('returns only for approved', async () => {
    const id = await seedProfile(db, { status: 'approved' });
    await expect(requireKycApproved(id)).resolves.toBeUndefined();
  });

  it.each([
    ['unverified', 'kyc_required'],
    ['pending', 'kyc_required'],
    ['manual_review', 'kyc_required'],
    ['rejected', 'kyc_rejected'],
    ['suspended', 'kyc_suspended'],
  ] as const)('throws for %s with code %s', async (status, code) => {
    const id = await seedProfile(db, { status });
    const err = await requireKycApproved(id).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(KycNotApprovedError);
    expect((err as KycNotApprovedError).code).toBe(code);
    expect((err as KycNotApprovedError).httpStatus).toBe(403);
    expect((err as KycNotApprovedError).status).toBe(status);
  });

  it('throws kyc_required for a missing row', async () => {
    const err = await requireKycApproved(newId('usr')).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as KycNotApprovedError).code).toBe('kyc_required');
    expect((err as KycNotApprovedError).status).toBe('missing');
  });

  it('propagates a DB error rather than allowing the movement — fails closed', async () => {
    const broken = {
      query: () => Promise.reject(new Error('connection terminated')),
    } as unknown as Tx;
    await expect(requireKycApproved('usr_x', { tx: broken })).rejects.toThrow(
      'connection terminated',
    );
  });
});

describe('requireAllKycApproved', () => {
  it('passes when every id is approved', async () => {
    const a = await seedProfile(db, { status: 'approved' });
    const b = await seedProfile(db, { status: 'approved' });
    await expect(requireAllKycApproved([a, b])).resolves.toBeUndefined();
  });

  it('throws deterministically on the lowest sorted failing id', async () => {
    const approved = await seedProfile(db, { status: 'approved' });
    const failing = [await seedProfile(db, { status: 'unverified' }), newId('usr')];
    const lowest = [...failing].sort()[0];
    for (let i = 0; i < 3; i += 1) {
      const err = await requireAllKycApproved([approved, ...failing]).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect((err as KycNotApprovedError).subjectId).toBe(lowest);
    }
  });

  it('an empty list passes (vacuous, by contract)', async () => {
    await expect(requireAllKycApproved([])).resolves.toBeUndefined();
  });
});

describe('getKycStatus', () => {
  it('reports canMoveFunds and the requirements ladder', async () => {
    const id = await seedProfile(db, { status: 'unverified' });
    const view = await getKycStatus(id);
    expect(view).toMatchObject({
      subjectId: id,
      status: 'unverified',
      canMoveFunds: false,
      attempt: 1,
    });
    expect(view.requirements).toEqual([
      { code: 'cip', state: 'missing' },
      { code: 'documents', state: 'missing' },
    ]);
  });

  it('throws SubjectNotFoundError for an unknown subject', async () => {
    await expect(getKycStatus(newId('usr'))).rejects.toThrow(SubjectNotFoundError);
  });
});
