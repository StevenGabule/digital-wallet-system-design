/**
 * §6.3 — envelope encryption against real LocalStack KMS: round-trip, AAD tamper, KMS-down
 * fail-closed, duplicate government id, KYB validation.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { getConfig, resetConfigWith } from '@app/config';
import { ValidationError } from '@app/core';
import { useTestSchema } from '@app/test-support';
import {
  decryptEnvelope,
  encryptEnvelope,
  envelopeAad,
  govIdFingerprint,
} from '../src/crypto.ts';
import { submitCip, submitKyb } from '../src/cip.ts';
import { ensureKycKmsKey } from '../src/bootstrap.ts';
import { DuplicateGovernmentIdError, EncryptionUnavailableError } from '../src/errors.ts';
import type { CipPerson } from '../src/types.ts';
import { ctx, seedProfile } from './helpers.ts';

const db = useTestSchema();

beforeAll(async () => {
  await ensureKycKmsKey();
});

export function person(overrides: Partial<CipPerson> = {}): CipPerson {
  return {
    legalFirstName: 'Jane',
    legalLastName: 'Doe',
    dateOfBirth: '1990-01-15',
    address: {
      line1: '1 Main St',
      city: 'Springfield',
      region: 'IL',
      postalCode: '62701',
      country: 'US',
    },
    governmentId: { type: 'ssn', value: `123-45-${Math.floor(Math.random() * 9000) + 1000}`, issuingCountry: 'US' },
    phone: '+15550001111',
    email: 'jane@example.com',
    ...overrides,
  };
}

describe('envelope encryption', () => {
  it('round-trips, and the ciphertext does not contain the plaintext', async () => {
    const payload = person({ legalFirstName: 'ZZROUNDTRIPZZ' });
    const aad = envelopeAad('usr_a', 1, 'cip');
    const env = await encryptEnvelope(payload, aad);
    expect(env.iv).toHaveLength(12);
    expect(env.authTag).toHaveLength(16);
    expect(env.ciphertext.toString('latin1')).not.toContain('ZZROUNDTRIPZZ');
    const decrypted = (await decryptEnvelope(env, aad, {
      subjectId: 'usr_a',
      purpose: 'test',
    })) as CipPerson;
    expect(decrypted.legalFirstName).toBe('ZZROUNDTRIPZZ');
  });

  it('a ciphertext copied to another subject fails to decrypt (AAD tamper)', async () => {
    const env = await encryptEnvelope(person(), envelopeAad('usr_victim', 1, 'cip'));
    await expect(
      decryptEnvelope(env, envelopeAad('usr_attacker', 1, 'cip'), {
        subjectId: 'usr_attacker',
        purpose: 'test',
      }),
    ).rejects.toThrow(/unable to authenticate|Unsupported state/i);
  });

  it('KMS unavailable → EncryptionUnavailableError, nothing decryptable stored', async () => {
    const original = getConfig().aws.endpointUrl;
    await resetConfigWith({ AWS_ENDPOINT_URL: 'http://127.0.0.1:9' });
    try {
      await expect(encryptEnvelope(person(), envelopeAad('usr_x', 1, 'cip'))).rejects.toThrow(
        EncryptionUnavailableError,
      );
    } finally {
      await resetConfigWith({ AWS_ENDPOINT_URL: original ?? '' });
    }
  });
});

describe('submitCip', () => {
  it('stores the envelope, and a second subject with the same government id gets 422', async () => {
    const a = await seedProfile(db);
    const b = await seedProfile(db);
    const shared = person();
    await ctx(() => submitCip(a, shared));

    const { rows } = await db.pool.query(
      `SELECT octet_length(ciphertext) AS len, gov_id_fingerprint FROM kyc_cip_records
        WHERE subject_id = $1 AND superseded_at IS NULL`,
      [a],
    );
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]?.len)).toBeGreaterThan(0);
    expect(Buffer.from(rows[0]?.gov_id_fingerprint as Buffer)).toEqual(
      govIdFingerprint(shared.governmentId.type, shared.governmentId.value),
    );

    await expect(
      ctx(() => submitCip(b, person({ governmentId: shared.governmentId }))),
    ).rejects.toThrow(DuplicateGovernmentIdError);
  });

  it('the same subject re-submitting replaces in place and succeeds', async () => {
    const a = await seedProfile(db);
    await ctx(() => submitCip(a, person()));
    await ctx(() => submitCip(a, person({ legalFirstName: 'Janet' })));
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM kyc_cip_records WHERE subject_id = $1`,
      [a],
    );
    expect(rows[0]).toMatchObject({ n: 1 });
    // Two history rows: one cip.submitted per submission.
    const { rows: history } = await db.pool.query(
      `SELECT count(*)::int AS n FROM kyc_status_history WHERE subject_id = $1 AND event = 'cip.submitted'`,
      [a],
    );
    expect(history[0]).toMatchObject({ n: 2 });
  });

  it.each([
    ['PO box address', { address: { line1: 'P.O. Box 12', city: 'X', region: 'IL', postalCode: '1', country: 'US' as const } }],
    ['non-US country', { address: { line1: '1 Main St', city: 'X', region: 'IL', postalCode: '1', country: 'CA' as unknown as 'US' } }],
    ['bad date', { dateOfBirth: '15/01/1990' }],
  ])('rejects %s at validation, storing nothing', async (_label, overrides) => {
    const a = await seedProfile(db);
    await expect(ctx(() => submitCip(a, person(overrides as Partial<CipPerson>)))).rejects.toThrow(
      ValidationError,
    );
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM kyc_cip_records WHERE subject_id = $1`,
      [a],
    );
    expect(rows[0]).toMatchObject({ n: 0 });
  });
});

describe('submitKyb', () => {
  it('a business with no control person fails validation', async () => {
    const m = await seedProfile(db, { subjectType: 'merchant' });
    await expect(
      ctx(() =>
        submitKyb(m, {
          legalName: 'Acme LLC',
          entityType: 'llc',
          taxId: '12-3456789',
          formationRegion: 'DE',
          mcc: '5999',
          address: person().address,
          owners: [{ role: 'beneficial_owner', ownershipBps: 5000, person: person() }],
        }),
      ),
    ).rejects.toThrow(/control person/);
  });

  it('writes one owner row per owner, each with its own envelope', async () => {
    const m = await seedProfile(db, { subjectType: 'merchant' });
    await ctx(() =>
      submitKyb(m, {
        legalName: 'Acme LLC',
        entityType: 'llc',
        taxId: '98-7654321',
        formationRegion: 'DE',
        mcc: '5999',
        address: person().address,
        owners: [
          { role: 'control_person', ownershipBps: 0, person: person() },
          { role: 'beneficial_owner', ownershipBps: 5000, person: person() },
        ],
      }),
    );
    const { rows } = await db.pool.query(
      `SELECT role, octet_length(ciphertext) AS len FROM kyb_beneficial_owners
        WHERE merchant_id = $1 ORDER BY role`,
      [m],
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(Number((row as { len: string }).len)).toBeGreaterThan(0);
  });
});
