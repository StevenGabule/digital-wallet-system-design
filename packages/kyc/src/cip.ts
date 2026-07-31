/**
 * Split 03 §6.3 — CIP/KYB capture. Encrypt OUTSIDE the transaction (KMS is a network call;
 * nothing networked inside `withTransaction`), then bind row + T2 transition atomically.
 */
import { newId, ValidationError } from '@app/core';
import { query, withTransaction } from '@app/db';
import type { Tx } from '@app/db';
import { PgErrorCode } from '@app/db';
import { DuplicateGovernmentIdError, SubjectNotFoundError } from './errors.ts';
import { applyTransition } from './transitions.ts';
import {
  ENC_VERSION,
  encryptEnvelope,
  envelopeAad,
  govIdFingerprint,
  nameFingerprint,
  type Envelope,
} from './crypto.ts';
import type { CipPerson, KybBusiness, SubjectId } from './types.ts';

const PO_BOX = /^\s*p\.?\s*o\.?\s*box/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function validateCipPerson(person: CipPerson): void {
  const problems: string[] = [];
  if (person.legalFirstName.trim() === '' || person.legalLastName.trim() === '') {
    problems.push('legal name is required');
  }
  if (!ISO_DATE.test(person.dateOfBirth) || Number.isNaN(Date.parse(person.dateOfBirth))) {
    problems.push('dateOfBirth must be an ISO 8601 date');
  }
  if (person.address.country !== 'US') problems.push('only US subjects are supported (X4)');
  if (PO_BOX.test(person.address.line1)) problems.push('a physical residential address is required');
  if (person.governmentId.value.trim() === '') problems.push('government id value is required');
  const usTypes = ['ssn', 'itin'];
  if (person.address.country === 'US' && !usTypes.includes(person.governmentId.type)) {
    if (!['passport', 'drivers_license'].includes(person.governmentId.type)) {
      problems.push('unsupported government id type');
    }
  }
  if (problems.length > 0) {
    // Field names only — never values. The message is client-visible.
    throw new ValidationError(`CIP validation failed: ${problems.join('; ')}`);
  }
}

function fullName(person: CipPerson): string {
  return [person.legalFirstName, person.legalMiddleName, person.legalLastName]
    .filter((part): part is string => part !== undefined && part !== '')
    .join(' ');
}

interface ProfileForCip {
  attempt: number;
  status: string;
}

async function currentAttempt(subjectId: SubjectId): Promise<number> {
  const { rows } = await query<ProfileForCip>(
    `SELECT attempt, status FROM kyc_profiles WHERE subject_id = $1`,
    [subjectId],
  );
  const row = rows[0];
  if (row === undefined) throw new SubjectNotFoundError(subjectId);
  return row.attempt;
}

function insertCipRecord(
  tx: Tx,
  subjectId: SubjectId,
  attempt: number,
  env: Envelope,
  govFp: Buffer,
  nameFp: Buffer,
): Promise<unknown> {
  // Same-attempt resubmission REPLACES in place ((subject, attempt) is the PK); the
  // supersede-on-reopen path in `reopenSubject` handles cross-attempt history.
  return tx.query(
    `INSERT INTO kyc_cip_records
       (subject_id, attempt, enc_version, kms_key_id, dek_wrapped, iv, auth_tag, ciphertext,
        gov_id_fingerprint, name_fingerprint, superseded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL)
     ON CONFLICT (subject_id, attempt) DO UPDATE SET
       enc_version = EXCLUDED.enc_version, kms_key_id = EXCLUDED.kms_key_id,
       dek_wrapped = EXCLUDED.dek_wrapped, iv = EXCLUDED.iv, auth_tag = EXCLUDED.auth_tag,
       ciphertext = EXCLUDED.ciphertext, gov_id_fingerprint = EXCLUDED.gov_id_fingerprint,
       name_fingerprint = EXCLUDED.name_fingerprint, superseded_at = NULL,
       created_at = now()`,
    [
      subjectId,
      attempt,
      env.encVersion,
      env.kmsKeyId,
      env.dekWrapped,
      env.iv,
      env.authTag,
      env.ciphertext,
      govFp,
      nameFp,
    ],
  );
}

function isDuplicateGovId(e: unknown): boolean {
  const err = e as { cause?: { code?: string; constraint?: string } };
  const cause = err.cause ?? (e as { code?: string; constraint?: string });
  return (
    cause?.code === (PgErrorCode.UniqueViolation as string) &&
    cause?.constraint === 'kyc_cip_gov_id_unique'
  );
}

export async function submitCip(subjectId: SubjectId, person: CipPerson): Promise<void> {
  validateCipPerson(person);
  const attempt = await currentAttempt(subjectId);
  const env = await encryptEnvelope(person, envelopeAad(subjectId, attempt, 'cip'));
  const govFp = govIdFingerprint(person.governmentId.type, person.governmentId.value);
  const nameFp = nameFingerprint(fullName(person), person.dateOfBirth, person.address.country);

  try {
    await withTransaction(
      async (tx) => {
        // T2 first: it takes FOR UPDATE and refuses any status but `unverified`, so the
        // ciphertext can never bind to a profile mid-review.
        await applyTransition(tx, { subjectId, event: 'cip.submitted', actorType: 'subject' });
        await insertCipRecord(tx, subjectId, attempt, env, govFp, nameFp);
      },
      { isolation: 'serializable' },
    );
  } catch (e) {
    if (isDuplicateGovId(e)) throw new DuplicateGovernmentIdError();
    throw e;
  }
}

/** 07 calls this for merchant KYB. Same machine, `subject_type = 'merchant'`. */
export async function submitKyb(subjectId: SubjectId, business: KybBusiness): Promise<void> {
  if (business.legalName.trim() === '') throw new ValidationError('legal name is required');
  if (business.taxId.trim() === '') throw new ValidationError('tax id is required');
  if (!business.owners.some((o) => o.role === 'control_person')) {
    throw new ValidationError('a business must declare a control person');
  }
  for (const owner of business.owners) {
    validateCipPerson(owner.person);
    if (owner.role === 'beneficial_owner' && owner.ownershipBps < 2500) {
      throw new ValidationError('beneficial owners are those at or above 25% ownership');
    }
  }

  const attempt = await currentAttempt(subjectId);
  const env = await encryptEnvelope(business, envelopeAad(subjectId, attempt, 'cip'));
  const govFp = govIdFingerprint('ein', business.taxId);
  const businessNameFp = nameFingerprint(business.legalName, '', 'US');

  const ownerRows = await Promise.all(
    business.owners.map(async (owner, i) => ({
      role: owner.role,
      ownershipBps: owner.ownershipBps,
      env: await encryptEnvelope(
        owner.person,
        // Owner AAD is index-tagged so two owners' rows cannot be swapped either.
        envelopeAad(`${subjectId}#${i}`, attempt, 'kyb_owner'),
      ),
      nameFp: nameFingerprint(
        fullName(owner.person),
        owner.person.dateOfBirth,
        owner.person.address.country,
      ),
    })),
  );

  try {
    await withTransaction(
      async (tx) => {
        await applyTransition(tx, { subjectId, event: 'cip.submitted', actorType: 'subject' });
        await insertCipRecord(tx, subjectId, attempt, env, govFp, businessNameFp);
        // Re-submission replaces the owner set wholesale.
        await tx.query(`DELETE FROM kyb_beneficial_owners WHERE merchant_id = $1`, [subjectId]);
        for (const o of ownerRows) {
          await tx.query(
            `INSERT INTO kyb_beneficial_owners
               (id, merchant_id, role, ownership_bps, enc_version, kms_key_id, dek_wrapped,
                iv, auth_tag, ciphertext, name_fingerprint)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              newId('kyo'),
              subjectId,
              o.role,
              o.ownershipBps,
              ENC_VERSION,
              o.env.kmsKeyId,
              o.env.dekWrapped,
              o.env.iv,
              o.env.authTag,
              o.env.ciphertext,
              o.nameFp,
            ],
          );
        }
      },
      { isolation: 'serializable' },
    );
  } catch (e) {
    if (isDuplicateGovId(e)) throw new DuplicateGovernmentIdError();
    throw e;
  }
}
