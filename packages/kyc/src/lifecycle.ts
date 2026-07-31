/**
 * Split 03 — lifecycle entry points around the state machine. Each opens its own
 * `withTransaction` EXCEPT `openProfile`, which composes into the caller's (registration
 * creates the user row and the profile row atomically).
 */
import type { Principal } from '@app/auth';
import { correlationId } from '@app/core';
import type { Tx } from '@app/db';
import { withTransaction } from '@app/db';
import { ConflictError } from '@app/core';
import { SubjectNotFoundError, TooManyKycAttemptsError } from './errors.ts';
import { applyTransition } from './transitions.ts';
import type { KycStatus, KycSubjectType, SubjectId } from './types.ts';

const MAX_ATTEMPTS = 3;

/** T1. INSERT + history row; §7 lists no event for profile.created. */
export async function openProfile(
  tx: Tx,
  p: { subjectId: SubjectId; subjectType: KycSubjectType },
): Promise<void> {
  await tx.query(`INSERT INTO kyc_profiles (subject_id, subject_type) VALUES ($1, $2)`, [
    p.subjectId,
    p.subjectType,
  ]);
  await tx.query(
    `INSERT INTO kyc_status_history
       (subject_id, from_status, to_status, event, actor_type, correlation_id)
     VALUES ($1, NULL, 'unverified', 'profile.created', 'system', $2)`,
    [p.subjectId, correlationId()],
  );
}

/** T14. Called by the admin route and by 10's freeze flow. */
export async function suspendSubject(
  subjectId: SubjectId,
  reasonCode: string,
  actor: Principal,
): Promise<void> {
  await withTransaction(
    async (tx) => {
      await applyTransition(tx, {
        subjectId,
        event: 'admin.suspend',
        actorType: 'agent',
        actorId: actor.userId,
        reasonCode,
      });
    },
    { isolation: 'serializable' },
  );
}

/**
 * T15, admin path. A sanctions-derived suspension can only leave through the two-approval
 * review (§5): the admin shortcut refuses it.
 */
export async function reinstateSubject(subjectId: SubjectId, actor: Principal): Promise<KycStatus> {
  // SERIALIZABLE (spec §6.1): the gate's TOCTOU protection needs suspend/reinstate to
  // participate in SSI with any transaction that gated on this row.
  return withTransaction(async (tx) => {
    const { rows } = await tx.query<{ status: KycStatus; status_reason: string | null }>(
      `SELECT status, status_reason FROM kyc_profiles WHERE subject_id = $1 FOR UPDATE`,
      [subjectId],
    );
    const row = rows[0];
    if (row === undefined) throw new SubjectNotFoundError(subjectId);
    if (row.status === 'suspended' && (row.status_reason ?? '').startsWith('sanctions')) {
      throw new ConflictError(
        'sanctions_review_required',
        'this suspension can only be lifted by review',
      );
    }
    const { to } = await applyTransition(tx, {
      subjectId,
      event: 'admin.reinstate',
      actorType: 'agent',
      actorId: actor.userId,
    });
    return to;
  }, { isolation: 'serializable' });
}

/**
 * T17. attempt += 1 (max 3), provider binding cleared, prior CIP row superseded, prior
 * documents abandoned — so the next attempt starts from a clean slate without losing the
 * old evidence.
 */
export async function reopenSubject(
  subjectId: SubjectId,
  actor: Principal,
): Promise<{ status: KycStatus; attempt: number }> {
  // SERIALIZABLE (spec §6.1): the gate's TOCTOU protection needs suspend/reinstate to
  // participate in SSI with any transaction that gated on this row.
  return withTransaction(async (tx) => {
    const { rows } = await tx.query<{ attempt: number }>(
      `SELECT attempt FROM kyc_profiles WHERE subject_id = $1 FOR UPDATE`,
      [subjectId],
    );
    const row = rows[0];
    if (row === undefined) throw new SubjectNotFoundError(subjectId);
    if (row.attempt >= MAX_ATTEMPTS) throw new TooManyKycAttemptsError();

    const nextAttempt = row.attempt + 1;
    const { to } = await applyTransition(tx, {
      subjectId,
      event: 'admin.reopen',
      actorType: 'agent',
      actorId: actor.userId,
      set: {
        attempt: nextAttempt,
        providerName: null,
        providerRef: null,
        decidedAt: null,
      },
    });
    await tx.query(
      `UPDATE kyc_cip_records SET superseded_at = now()
        WHERE subject_id = $1 AND superseded_at IS NULL`,
      [subjectId],
    );
    await tx.query(
      `UPDATE kyc_documents SET state = 'abandoned'
        WHERE subject_id = $1 AND state <> 'abandoned' AND attempt < $2`,
      [subjectId, nextAttempt],
    );
    return { status: to, attempt: nextAttempt };
  }, { isolation: 'serializable' });
}
