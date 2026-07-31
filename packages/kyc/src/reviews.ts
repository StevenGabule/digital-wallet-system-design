/**
 * Split 03 §6.6/§6.5 — the manual review queue (four-eyes on anything sanctions-derived)
 * and the list-refresh sweep.
 */
import type { Clock } from '@app/clock';
import type { Principal } from '@app/auth';
import { AppError, ConflictError } from '@app/core';
import { query, withTransaction } from '@app/db';
import type { Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { PgErrorCode } from '@app/db';
import { decryptEnvelope, envelopeAad, nameFingerprint } from './crypto.ts';
import { insertScreeningRow, openAmlCase, openReview, type ReviewKind } from './evidence.ts';
import { applyTransition } from './transitions.ts';
import { subjectQueryName } from './screeners.ts';
import type {
  CipPerson,
  KycStatus,
  KybBusiness,
  SanctionsScreener,
  ScreeningSubject,
  SubjectId,
} from './types.ts';

export interface ReviewRow {
  id: string;
  subject_id: string;
  kind: ReviewKind;
  state: 'open' | 'decided' | 'withdrawn';
  required_approvals: number;
  screening_id: string | null;
  sla_due_at: Date;
  created_at: Date;
}

export async function listOpenReviews(
  kind?: ReviewKind,
  limit = 50,
): Promise<ReviewRow[]> {
  const { rows } = await query<ReviewRow>(
    kind === undefined
      ? `SELECT * FROM kyc_reviews WHERE state = 'open' ORDER BY sla_due_at LIMIT $1`
      : `SELECT * FROM kyc_reviews WHERE state = 'open' AND kind = $2 ORDER BY sla_due_at LIMIT $1`,
    kind === undefined ? [limit] : [limit, kind],
  );
  return rows;
}

/**
 * One vote per agent (the PK), N approvals to approve (2 for sanctions kinds), any single
 * reject decides rejection. The review row is locked FOR UPDATE so exactly one vote fires
 * the transition.
 */
export async function decideReview(
  reviewId: string,
  agent: Principal,
  vote: 'approve' | 'reject',
  note?: string,
): Promise<{
  reviewState: 'open' | 'decided';
  approvalsRecorded: number;
  approvalsRequired: number;
  status: KycStatus;
}> {
  return withTransaction(
    async (tx) => {
      const { rows } = await tx.query<ReviewRow>(
        `SELECT * FROM kyc_reviews WHERE id = $1 FOR UPDATE`,
        [reviewId],
      );
      const review = rows[0];
      if (review === undefined) {
        throw new AppError({ code: 'review_not_found', httpStatus: 404, message: 'no such review' });
      }
      if (review.state !== 'open') {
        throw new ConflictError('review_already_decided', 'this review is already decided');
      }

      try {
        await tx.query(
          `INSERT INTO kyc_review_votes (review_id, agent_id, vote, note)
           VALUES ($1, $2, $3, $4)`,
          [reviewId, agent.userId, vote, note ?? null],
        );
      } catch (e) {
        const cause = e as { code?: string; constraint?: string };
        if (cause.code === (PgErrorCode.UniqueViolation as string)) {
          throw new ConflictError('duplicate_agent_vote', 'this agent has already voted');
        }
        throw e;
      }

      const { rows: votes } = await tx.query<{ vote: 'approve' | 'reject' }>(
        `SELECT vote FROM kyc_review_votes WHERE review_id = $1`,
        [reviewId],
      );
      const approvals = votes.filter((v) => v.vote === 'approve').length;

      const decide = async (decision: 'approve' | 'reject') => {
        await tx.query(
          `UPDATE kyc_reviews SET state = 'decided', decision = $2, decided_at = now()
            WHERE id = $1`,
          [reviewId, decision],
        );
        if (decision === 'approve') {
          // T10/T15. Approving a sanctions review means a human cleared the match against
          // the screening's list version — stamp it so `approved` satisfies its CHECK.
          const listVersion = await reviewListVersion(tx, review);
          const { to } = await applyTransition(tx, {
            subjectId: review.subject_id,
            event: 'review.approved',
            actorType: 'agent',
            actorId: agent.userId,
            reviewId,
            set: { screenedListVersion: listVersion },
          });
          return to;
        }
        const { to } = await applyTransition(tx, {
          subjectId: review.subject_id,
          event: 'review.rejected',
          actorType: 'agent',
          actorId: agent.userId,
          reviewId,
          reasonCode: `review_${review.kind}`,
        });
        return to;
      };

      if (vote === 'reject') {
        const status = await decide('reject');
        return {
          reviewState: 'decided' as const,
          approvalsRecorded: approvals,
          approvalsRequired: review.required_approvals,
          status,
        };
      }
      if (approvals >= review.required_approvals) {
        const status = await decide('approve');
        return {
          reviewState: 'decided' as const,
          approvalsRecorded: approvals,
          approvalsRequired: review.required_approvals,
          status,
        };
      }
      const { rows: profile } = await tx.query<{ status: KycStatus }>(
        `SELECT status FROM kyc_profiles WHERE subject_id = $1`,
        [review.subject_id],
      );
      return {
        reviewState: 'open' as const,
        approvalsRecorded: approvals,
        approvalsRequired: review.required_approvals,
        status: profile[0]?.status ?? 'manual_review',
      };
    },
    { isolation: 'serializable' },
  );
}

async function reviewListVersion(tx: Pick<Tx, 'query'>, review: ReviewRow): Promise<string> {
  if (review.screening_id !== null) {
    const { rows } = await tx.query<{ list_version: string }>(
      `SELECT list_version FROM sanctions_screenings WHERE id = $1`,
      [review.screening_id],
    );
    if (rows[0] !== undefined) return rows[0].list_version;
  }
  const { rows } = await tx.query<{ screened_list_version: string | null }>(
    `SELECT screened_list_version FROM kyc_profiles WHERE subject_id = $1`,
    [review.subject_id],
  );
  return rows[0]?.screened_list_version ?? 'manual';
}

/**
 * §6.5 list-refresh: sweep approved subjects whose `screened_list_version` is stale.
 * A hit or fuzzy suspends (T12/T13, two-approval review); clear re-stamps. Screener
 * failures skip the subject — it stays due and the next batch retries.
 */
export async function rescreenBatch(
  limit: number,
  deps: { screener: SanctionsScreener; clock: Clock },
): Promise<{ screened: number; suspended: number }> {
  const current = await deps.screener.listVersion();
  await query(
    `INSERT INTO sanctions_list_versions (version, source, entry_count)
     VALUES ($1, $2, 0) ON CONFLICT (version) DO NOTHING`,
    [current, deps.screener.name],
  );

  const { rows } = await query<{ subject_id: string; subject_type: 'user' | 'merchant'; attempt: number }>(
    `SELECT subject_id, subject_type, attempt FROM kyc_profiles
      WHERE status = 'approved' AND screened_list_version <> $1
      ORDER BY updated_at LIMIT $2`,
    [current, limit],
  );

  let screened = 0;
  let suspended = 0;
  for (const row of rows) {
    let subject: ScreeningSubject;
    try {
      subject = await rescreenSubject(row);
    } catch {
      continue; // CIP unreadable: skip, alarmed by the decrypt path's own logging
    }
    let outcome;
    try {
      outcome = await deps.screener.screen(subject, { timeoutMs: 5_000 });
    } catch {
      continue; // screener unavailable: stays due, next batch retries
    }
    screened += 1;

    if (outcome.decision === 'clear') {
      await withTransaction(async (tx) => {
        await insertScreeningRow(tx, {
          context: 'list_refresh',
          subjectId: row.subject_id,
          counterpartyKind: subject.kind,
          queryFingerprint: nameFingerprint(
            subjectQueryName(subject),
            'dateOfBirth' in subject ? subject.dateOfBirth : '',
            'US',
          ),
          outcome,
          latencyMs: 0,
          screenerName: deps.screener.name,
          at: deps.clock.now(),
        });
        await tx.query(
          `UPDATE kyc_profiles SET screened_list_version = $2, screened_at = now(),
                  updated_at = now()
            WHERE subject_id = $1`,
          [row.subject_id, outcome.listVersion],
        );
      });
      continue;
    }

    suspended += 1;
    const isHit = outcome.decision === 'hit';
    await withTransaction(
      async (tx) => {
        const screeningId = await insertScreeningRow(tx, {
          context: 'list_refresh',
          subjectId: row.subject_id,
          counterpartyKind: subject.kind,
          queryFingerprint: nameFingerprint(
            subjectQueryName(subject),
            'dateOfBirth' in subject ? subject.dateOfBirth : '',
            'US',
          ),
          outcome,
          latencyMs: 0,
          screenerName: deps.screener.name,
          at: deps.clock.now(),
        });
        const review = await openReview(tx, {
          subjectId: row.subject_id,
          kind: isHit ? 'sanctions_hit' : 'sanctions_fuzzy',
          screeningId,
          clock: deps.clock,
        });
        await applyTransition(tx, {
          subjectId: row.subject_id,
          event: isHit ? 'screening.hit' : 'screening.fuzzy',
          actorType: 'screener',
          reasonCode: isHit ? 'sanctions_hit' : 'sanctions_fuzzy',
          screeningId,
          reviewId: review.reviewId,
        });
        if (isHit) {
          await openAmlCase(tx, { subjectId: row.subject_id, trigger: 'sanctions_hit', screeningId });
          await enqueueEvent(tx, {
            type: 'sanctions.hit',
            aggregateId: row.subject_id,
            payload: { context: 'list_refresh', screeningId, counterpartyKind: subject.kind },
          });
        } else {
          await enqueueEvent(tx, {
            type: 'sanctions.review_required',
            aggregateId: row.subject_id,
            payload: { context: 'list_refresh', screeningId, reviewId: review.reviewId },
          });
        }
      },
      { isolation: 'serializable' },
    );
  }
  return { screened, suspended };
}

async function rescreenSubject(row: {
  subject_id: SubjectId;
  subject_type: 'user' | 'merchant';
  attempt: number;
}): Promise<ScreeningSubject> {
  const { rows } = await query<{
    enc_version: number;
    kms_key_id: string;
    dek_wrapped: Buffer;
    iv: Buffer;
    auth_tag: Buffer;
    ciphertext: Buffer;
  }>(
    `SELECT enc_version, kms_key_id, dek_wrapped, iv, auth_tag, ciphertext
       FROM kyc_cip_records WHERE subject_id = $1 AND attempt = $2 AND superseded_at IS NULL`,
    [row.subject_id, row.attempt],
  );
  const record = rows[0];
  if (record === undefined) throw new Error('no live CIP record');
  const payload = await decryptEnvelope(
    {
      encVersion: record.enc_version,
      kmsKeyId: record.kms_key_id,
      dekWrapped: record.dek_wrapped,
      iv: record.iv,
      authTag: record.auth_tag,
      ciphertext: record.ciphertext,
    },
    envelopeAad(row.subject_id, row.attempt, 'cip'),
    { subjectId: row.subject_id, purpose: 'list_refresh_screen' },
  );
  if (row.subject_type === 'user') {
    const person = payload as CipPerson;
    return {
      kind: 'user',
      subjectId: row.subject_id,
      fullName: [person.legalFirstName, person.legalMiddleName, person.legalLastName]
        .filter((p): p is string => p !== undefined && p !== '')
        .join(' '),
      dateOfBirth: person.dateOfBirth,
      country: person.address.country,
    };
  }
  const business = payload as KybBusiness;
  return {
    kind: 'merchant',
    subjectId: row.subject_id,
    legalName: business.legalName,
    taxIdFingerprint: '',
    country: 'US',
  };
}
