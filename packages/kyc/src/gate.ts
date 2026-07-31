/**
 * Split 03 §6.1 — the hard gate. One primary-key read; no Redis, no in-process memo
 * (deliberate simplification, upgrade trigger: the gate in a write-path flame graph).
 *
 * A DB error propagates unchanged — the gate fails closed, never open. With `tx` the read
 * joins that transaction's snapshot, so a concurrent suspend serializes against it; callers
 * that post entries MUST pass `tx` (a gate call outside the ledger transaction is a TOCTOU
 * window, and 13 audits for it).
 */
import { query } from '@app/db';
import type { Tx } from '@app/db';
import { KycNotApprovedError, SubjectNotFoundError } from './errors.ts';
import type { KycStatus, KycStatusView, SubjectId } from './types.ts';

interface StatusRow {
  subject_id: string;
  subject_type: 'user' | 'merchant';
  status: KycStatus;
  attempt: number;
  updated_at: Date;
}

type Queryable = Pick<Tx, 'query'>;

function q(opts?: { tx?: Tx }): Queryable {
  return opts?.tx ?? { query };
}

export async function requireKycApproved(
  subjectId: SubjectId,
  opts?: { tx?: Tx },
): Promise<void> {
  const { rows } = await q(opts).query<Pick<StatusRow, 'status'>>(
    `SELECT status FROM kyc_profiles WHERE subject_id = $1`,
    [subjectId],
  );
  const status = rows[0]?.status;
  if (status === 'approved') return;
  throw new KycNotApprovedError(subjectId, status ?? 'missing');
}

/** Same, for every id, in sorted order so the thrown error is deterministic. One query. */
export async function requireAllKycApproved(
  subjectIds: readonly SubjectId[],
  opts?: { tx?: Tx },
): Promise<void> {
  if (subjectIds.length === 0) return;
  const sorted = [...new Set(subjectIds)].sort();
  const { rows } = await q(opts).query<Pick<StatusRow, 'subject_id' | 'status'>>(
    `SELECT subject_id, status FROM kyc_profiles WHERE subject_id = ANY($1)`,
    [sorted],
  );
  const byId = new Map(rows.map((r) => [r.subject_id, r.status]));
  for (const id of sorted) {
    const status = byId.get(id);
    if (status !== 'approved') throw new KycNotApprovedError(id, status ?? 'missing');
  }
}

/**
 * §6.2's requirements column: what is still missing before `submitApplication` can run.
 * A user needs CIP + (passport OR both gov-id sides) + a selfie; a merchant needs KYB CIP +
 * a business_formation document. The exact codes are 03's own vocabulary (the spec pins the
 * shape, not the codes).
 */
export async function getKycStatus(
  subjectId: SubjectId,
  opts?: { tx?: Tx },
): Promise<KycStatusView> {
  const db = q(opts);
  const { rows } = await db.query<StatusRow>(
    `SELECT subject_id, subject_type, status, attempt, updated_at
       FROM kyc_profiles WHERE subject_id = $1`,
    [subjectId],
  );
  const row = rows[0];
  if (row === undefined) throw new SubjectNotFoundError(subjectId);

  const [{ rows: cipRows }, { rows: docRows }] = await Promise.all([
    db.query(
      `SELECT 1 FROM kyc_cip_records
        WHERE subject_id = $1 AND attempt = $2 AND superseded_at IS NULL`,
      [subjectId, row.attempt],
    ),
    db.query<{ doc_type: string }>(
      `SELECT doc_type FROM kyc_documents
        WHERE subject_id = $1 AND attempt = $2 AND state = 'uploaded'`,
      [subjectId, row.attempt],
    ),
  ]);

  const docs = new Set(docRows.map((d) => d.doc_type));
  const documentsSatisfied =
    row.subject_type === 'user'
      ? (docs.has('passport') || (docs.has('government_id_front') && docs.has('government_id_back'))) &&
        docs.has('selfie')
      : // Split 07 (its plan D2): KYB v1 verifies on data + screening alone; formation
        // documents are accepted when uploaded but not mandated. Upgrade trigger: a
        // compliance requirement for formation docs at submit.
        true;

  const requirements = [
    { code: 'cip', state: cipRows.length > 0 ? ('satisfied' as const) : ('missing' as const) },
    { code: 'documents', state: documentsSatisfied ? ('satisfied' as const) : ('missing' as const) },
  ];

  return {
    subjectId: row.subject_id,
    subjectType: row.subject_type,
    status: row.status,
    canMoveFunds: row.status === 'approved',
    attempt: row.attempt,
    requirements,
    updatedAt: row.updated_at,
  };
}
