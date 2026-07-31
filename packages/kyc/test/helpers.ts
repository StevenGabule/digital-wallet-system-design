import { newId, runWithContext } from '@app/core';
import type { TestDb } from '@app/test-support';
import type { CipPerson, KycStatus, KycSubjectType } from '../src/types.ts';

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
    governmentId: {
      type: 'ssn',
      value: `${Math.floor(Math.random() * 900) + 100}-45-${Math.floor(Math.random() * 9000) + 1000}`,
      issuingCountry: 'US',
    },
    phone: '+15550001111',
    email: 'jane@example.com',
    ...overrides,
  };
}

/** The shape every coded AppError shares, for assertion narrowing in tests. */
export interface ConflictLike {
  code: string;
  httpStatus: number;
}

/**
 * Directly seed a satisfying uploaded-document set (passport + selfie), bypassing S3 —
 * the presigned-POST path has its own suite; application tests only need the requirement
 * satisfied.
 */
export async function seedUploadedDocs(db: TestDb, subjectId: string, attempt = 1): Promise<void> {
  for (const docType of ['passport', 'selfie'] as const) {
    const id = newId('kyd');
    await db.pool.query(
      `INSERT INTO kyc_documents
         (id, subject_id, attempt, doc_type, state, s3_bucket, s3_key, content_type,
          byte_size, sha256, upload_expires_at, uploaded_at)
       VALUES ($1, $2, $3, $4, 'uploaded', 'test-bucket', $1, 'image/png', 16, $5, now(), now())`,
      [id, subjectId, attempt, docType, Buffer.alloc(32, 3)],
    );
  }
}

/** Seed a profile at an arbitrary status, satisfying every CHECK on the way. */
export async function seedProfile(
  db: TestDb,
  opts: { status?: KycStatus; subjectType?: KycSubjectType; attempt?: number; statusReason?: string } = {},
): Promise<string> {
  const subjectType = opts.subjectType ?? 'user';
  const id = newId(subjectType === 'user' ? 'usr' : 'mer');
  const status = opts.status ?? 'unverified';
  const decided = ['approved', 'rejected', 'suspended'].includes(status) ? 'now()' : 'NULL';
  const listVersion = status === 'approved' || status === 'suspended' ? `'v-seed'` : 'NULL';
  await db.pool.query(
    `INSERT INTO kyc_profiles
       (subject_id, subject_type, status, status_reason, attempt, decided_at, screened_list_version)
     VALUES ($1, $2, $3, $4, $5, ${decided}, ${listVersion})`,
    [id, subjectType, status, opts.statusReason ?? null, opts.attempt ?? 1],
  );
  return id;
}

/** Every transition needs ambient RequestContext for the history row and the outbox. */
export function ctx<T>(fn: () => Promise<T>): Promise<T> {
  return runWithContext(
    { correlationId: `req_${newId('evt').slice(4)}`, requestId: newId('evt') },
    fn,
  );
}

export async function historyOf(
  db: TestDb,
  subjectId: string,
): Promise<{ from_status: string | null; to_status: string; event: string }[]> {
  const { rows } = await db.pool.query<{
    from_status: string | null;
    to_status: string;
    event: string;
  }>(
    `SELECT from_status, to_status, event FROM kyc_status_history
      WHERE subject_id = $1 ORDER BY id`,
    [subjectId],
  );
  return rows;
}

export async function outboxEventsFor(
  db: TestDb,
  aggregateId: string,
): Promise<{ type: string; payload: Record<string, unknown> }[]> {
  const { rows } = await db.pool.query<{ type: string; payload: Record<string, unknown> }>(
    `SELECT type, payload FROM outbox_events WHERE aggregate_id = $1 ORDER BY created_at, event_id`,
    [aggregateId],
  );
  return rows;
}
