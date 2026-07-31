/**
 * Split 03 §6.5/§6.6 — submitApplication (T3/T4/T5), applyProviderVerdict (T6–T8, idempotent
 * on verdictSeq), and the poll worker (T9's three-timeout rule, backoff on the Clock).
 *
 * Everything networked (KMS decrypt, screener, provider) runs OUTSIDE `withTransaction`;
 * the transaction binds evidence + transition + events atomically.
 */
import type { Clock } from '@app/clock';
import { ConflictError, log } from '@app/core';
import { query, withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import {
  decryptEnvelope,
  envelopeAad,
  govIdFingerprint,
  nameFingerprint,
  type Envelope,
} from './crypto.ts';
import { insertScreeningRow, openAmlCase, openReview } from './evidence.ts';
import { getKycStatus } from './gate.ts';
import { SubjectNotFoundError } from './errors.ts';
import { subjectQueryName } from './screeners.ts';
import { applyTransition } from './transitions.ts';
import type {
  CipPerson,
  KycProvider,
  KycStatusView,
  KycSubjectType,
  KycVerdict,
  KybBusiness,
  SanctionsScreener,
  ScreeningOutcome,
  ScreeningSubject,
  SubjectId,
  SubmittedDocument,
} from './types.ts';

export interface KycDeps {
  provider: KycProvider;
  screener: SanctionsScreener;
  clock: Clock;
}

const ONBOARDING_SCREEN_TIMEOUT_MS = 5_000;

interface CipRecordRow {
  attempt: number;
  enc_version: number;
  kms_key_id: string;
  dek_wrapped: Buffer;
  iv: Buffer;
  auth_tag: Buffer;
  ciphertext: Buffer;
}

function toEnvelope(row: CipRecordRow): Envelope {
  return {
    encVersion: row.enc_version,
    kmsKeyId: row.kms_key_id,
    dekWrapped: row.dek_wrapped,
    iv: row.iv,
    authTag: row.auth_tag,
    ciphertext: row.ciphertext,
  };
}

async function loadCip(
  subjectId: SubjectId,
  attempt: number,
  purpose: string,
): Promise<unknown> {
  const { rows } = await query<CipRecordRow>(
    `SELECT attempt, enc_version, kms_key_id, dek_wrapped, iv, auth_tag, ciphertext
       FROM kyc_cip_records
      WHERE subject_id = $1 AND attempt = $2 AND superseded_at IS NULL`,
    [subjectId, attempt],
  );
  const row = rows[0];
  if (row === undefined) throw new ConflictError('cip_incomplete', 'CIP has not been submitted');
  return decryptEnvelope(toEnvelope(row), envelopeAad(subjectId, attempt, 'cip'), {
    subjectId,
    purpose,
  });
}

/** The screening subjects for an application: the subject, plus every KYB owner. */
async function screeningSubjects(
  subjectId: SubjectId,
  subjectType: KycSubjectType,
  attempt: number,
  purpose: string,
): Promise<{ subjects: ScreeningSubject[]; person?: CipPerson; business?: KybBusiness }> {
  if (subjectType === 'user') {
    const person = (await loadCip(subjectId, attempt, purpose)) as CipPerson;
    const fullName = [person.legalFirstName, person.legalMiddleName, person.legalLastName]
      .filter((p): p is string => p !== undefined && p !== '')
      .join(' ');
    return {
      person,
      subjects: [
        {
          kind: 'user',
          subjectId,
          fullName,
          dateOfBirth: person.dateOfBirth,
          country: person.address.country,
        },
      ],
    };
  }

  const business = (await loadCip(subjectId, attempt, purpose)) as KybBusiness;
  const subjects: ScreeningSubject[] = [
    {
      kind: 'merchant',
      subjectId,
      legalName: business.legalName,
      taxIdFingerprint: govIdFingerprint('ein', business.taxId).toString('hex'),
      country: 'US',
    },
  ];
  const { rows: owners } = await query<{ id: string }>(
    `SELECT id FROM kyb_beneficial_owners WHERE merchant_id = $1 ORDER BY id`,
    [subjectId],
  );
  business.owners.forEach((owner, i) => {
    const fullName = [owner.person.legalFirstName, owner.person.legalMiddleName, owner.person.legalLastName]
      .filter((p): p is string => p !== undefined && p !== '')
      .join(' ');
    subjects.push({
      kind: 'beneficial_owner',
      ownerId: owners[i]?.id ?? `kyo_unknown_${i}`,
      merchantId: subjectId,
      fullName,
      dateOfBirth: owner.person.dateOfBirth,
    });
  });
  return { business, subjects };
}

function queryFingerprint(subject: ScreeningSubject): Buffer {
  const dob = 'dateOfBirth' in subject ? subject.dateOfBirth : '';
  return nameFingerprint(subjectQueryName(subject), dob, 'US');
}

/**
 * T3 (screen clear → provider), T4 (hit → rejected + AML case), T5 (fuzzy → manual_review,
 * two approvals). On any screen throw nothing is written — fail closed.
 */
export async function submitApplication(
  subjectId: SubjectId,
  deps: KycDeps,
): Promise<KycStatusView> {
  const view = await getKycStatus(subjectId);
  if (view.status !== 'unverified') {
    throw new ConflictError('invalid_state_transition', 'the application cannot be submitted now');
  }
  if (view.requirements.some((r) => r.code === 'cip' && r.state === 'missing')) {
    throw new ConflictError('cip_incomplete', 'CIP has not been submitted');
  }
  if (view.requirements.some((r) => r.code === 'documents' && r.state === 'missing')) {
    throw new ConflictError('documents_incomplete', 'required documents are missing');
  }

  const { subjects, person, business } = await screeningSubjects(
    subjectId,
    view.subjectType,
    view.attempt,
    'provider_submission',
  );

  // Screen the subject and (for KYB) every owner. First non-clear decision decides.
  const started = deps.clock.nowMs();
  const outcomes: { subject: ScreeningSubject; outcome: ScreeningOutcome }[] = [];
  for (const subject of subjects) {
    const outcome = await deps.screener.screen(subject, {
      timeoutMs: ONBOARDING_SCREEN_TIMEOUT_MS,
    });
    outcomes.push({ subject, outcome });
    if (outcome.decision !== 'clear') break;
  }
  const latencyMs = deps.clock.nowMs() - started;
  const worst = outcomes[outcomes.length - 1];
  if (worst === undefined) throw new Error('screening produced no outcomes');

  if (worst.outcome.decision === 'hit') {
    await withTransaction(
      async (tx) => {
        const screeningId = await insertScreeningRow(tx, {
          context: 'onboarding',
          subjectId,
          counterpartyKind: worst.subject.kind,
          counterpartyRef: subjectMatchRef(worst.subject),
          queryFingerprint: queryFingerprint(worst.subject),
          outcome: worst.outcome,
          latencyMs,
          screenerName: deps.screener.name,
          at: deps.clock.now(),
        });
        await applyTransition(tx, {
          subjectId,
          event: 'screening.hit',
          actorType: 'screener',
          reasonCode: 'sanctions_hit',
          screeningId,
        });
        await openAmlCase(tx, { subjectId, trigger: 'sanctions_hit', screeningId });
        await enqueueEvent(tx, {
          type: 'sanctions.hit',
          aggregateId: subjectId,
          payload: {
            context: 'onboarding',
            screeningId,
            counterpartyKind: worst.subject.kind,
          },
        });
      },
      { isolation: 'serializable' },
    );
    return getKycStatus(subjectId);
  }

  if (worst.outcome.decision === 'fuzzy') {
    await withTransaction(
      async (tx) => {
        const screeningId = await insertScreeningRow(tx, {
          context: 'onboarding',
          subjectId,
          counterpartyKind: worst.subject.kind,
          counterpartyRef: subjectMatchRef(worst.subject),
          queryFingerprint: queryFingerprint(worst.subject),
          outcome: worst.outcome,
          latencyMs,
          screenerName: deps.screener.name,
          at: deps.clock.now(),
        });
        const review = await openReview(tx, {
          subjectId,
          kind: 'sanctions_fuzzy',
          screeningId,
          clock: deps.clock,
        });
        await applyTransition(tx, {
          subjectId,
          event: 'screening.fuzzy',
          actorType: 'screener',
          reasonCode: 'sanctions_fuzzy',
          screeningId,
          reviewId: review.reviewId,
          eventExtras: {
            reviewKind: 'sanctions_fuzzy',
            reviewId: review.reviewId,
            slaDueAt: review.slaDueAt.toISOString(),
          },
        });
        await enqueueEvent(tx, {
          type: 'sanctions.review_required',
          aggregateId: subjectId,
          payload: { context: 'onboarding', screeningId, reviewId: review.reviewId },
        });
      },
      { isolation: 'serializable' },
    );
    return getKycStatus(subjectId);
  }

  // Clear → the provider. Networked, so OUTSIDE the transaction; a throw leaves the subject
  // `unverified` with no provider_ref (§8).
  const documents = await uploadedDocuments(subjectId, view.attempt);
  const ack = await deps.provider.submit({
    subjectId,
    subjectType: view.subjectType,
    attempt: view.attempt,
    ...(person !== undefined ? { person } : {}),
    ...(business !== undefined ? { business } : {}),
    documents,
  });

  await withTransaction(
    async (tx) => {
      for (const { subject, outcome } of outcomes) {
        await insertScreeningRow(tx, {
          context: 'onboarding',
          subjectId,
          counterpartyKind: subject.kind,
          counterpartyRef: subjectMatchRef(subject),
          queryFingerprint: queryFingerprint(subject),
          outcome,
          latencyMs,
          screenerName: deps.screener.name,
          at: deps.clock.now(),
        });
      }
      await applyTransition(tx, {
        subjectId,
        event: 'application.submitted',
        actorType: 'subject',
        set: {
          providerName: deps.provider.name,
          providerRef: ack.providerRef,
          submittedAt: ack.acceptedAt,
          screenedListVersion: worst.outcome.listVersion,
          screenedAt: deps.clock.now(),
        },
      });
    },
    { isolation: 'serializable' },
  );
  return getKycStatus(subjectId);
}

function subjectMatchRef(subject: ScreeningSubject): string {
  switch (subject.kind) {
    case 'user':
    case 'merchant':
      return subject.subjectId;
    case 'beneficial_owner':
      return subject.ownerId;
    case 'external_bank':
    case 'card':
      return subject.fundingSourceId;
  }
}

async function uploadedDocuments(
  subjectId: SubjectId,
  attempt: number,
): Promise<SubmittedDocument[]> {
  const { rows } = await query<{
    id: string;
    doc_type: SubmittedDocument['docType'];
    s3_bucket: string;
    s3_key: string;
    sha256: Buffer;
  }>(
    `SELECT id, doc_type, s3_bucket, s3_key, sha256 FROM kyc_documents
      WHERE subject_id = $1 AND attempt = $2 AND state = 'uploaded' ORDER BY id`,
    [subjectId, attempt],
  );
  return rows.map((r) => ({
    documentId: r.id,
    docType: r.doc_type,
    s3Bucket: r.s3_bucket,
    s3Key: r.s3_key,
    sha256: r.sha256.toString('hex'),
  }));
}

/**
 * §6.6 — the single entry point for provider verdicts, idempotent on
 * `(providerRef, verdictSeq)`: a duplicate or out-of-order verdict where
 * `verdictSeq <= provider_verdict_seq` is a no-op.
 */
export async function applyProviderVerdict(verdict: KycVerdict, deps: KycDeps): Promise<void> {
  await withTransaction(
    async (tx) => {
      const { rows } = await tx.query<{
        subject_id: string;
        status: string;
        provider_verdict_seq: number;
      }>(
        `SELECT subject_id, status, provider_verdict_seq FROM kyc_profiles
          WHERE provider_ref = $1 FOR UPDATE`,
        [verdict.providerRef],
      );
      const row = rows[0];
      if (row === undefined) {
        // A verdict is not authority to create a subject (§8): warn, drop, alarm via metric.
        log.warn({ providerRef: verdict.providerRef }, 'verdict for unknown provider_ref dropped');
        return;
      }
      if (verdict.verdictSeq <= row.provider_verdict_seq) return; // duplicate / out-of-order

      const bumpSeq = { providerVerdictSeq: verdict.verdictSeq };
      const bumpOnly = () =>
        tx.query(
          `UPDATE kyc_profiles SET provider_verdict_seq = $2, updated_at = now()
            WHERE subject_id = $1`,
          [row.subject_id, verdict.verdictSeq],
        );

      // A decided verdict for a profile OUR review queue is holding (T8 already fired) is
      // the vendor's ops team resolving its own pend: the open provider review is withdrawn
      // and the decision lands as review.approved/rejected with the provider as actor.
      const resolveThroughReview = async (decision: 'approved' | 'rejected') => {
        await tx.query(
          `UPDATE kyc_reviews SET state = 'withdrawn' WHERE subject_id = $1 AND state = 'open'
             AND kind IN ('provider_pend', 'provider_timeout')`,
          [row.subject_id],
        );
        await applyTransition(tx, {
          subjectId: row.subject_id,
          event: decision === 'approved' ? 'review.approved' : 'review.rejected',
          actorType: 'provider',
          ...(verdict.outcome === 'rejected' ? { reasonCode: verdict.reasonCode } : {}),
          set: bumpSeq,
        });
      };

      switch (verdict.outcome) {
        case 'pending':
          await bumpOnly();
          return;
        case 'approved':
          if (row.status === 'pending') {
            await applyTransition(tx, {
              subjectId: row.subject_id,
              event: 'provider.approved',
              actorType: 'provider',
              set: bumpSeq,
            });
          } else if (row.status === 'manual_review') {
            await resolveThroughReview('approved');
          } else {
            await bumpOnly(); // late verdict after a terminal decision: recorded, not applied
          }
          return;
        case 'rejected':
          if (row.status === 'pending') {
            await applyTransition(tx, {
              subjectId: row.subject_id,
              event: 'provider.rejected',
              actorType: 'provider',
              reasonCode: verdict.reasonCode,
              set: bumpSeq,
            });
          } else if (row.status === 'manual_review') {
            await resolveThroughReview('rejected');
          } else {
            await bumpOnly();
          }
          return;
        case 'manual_review': {
          if (row.status !== 'pending') {
            await bumpOnly(); // already parked (or decided): the repeat is a heartbeat
            return;
          }
          const review = await openReview(tx, {
            subjectId: row.subject_id,
            kind: 'provider_pend',
            clock: deps.clock,
          });
          await applyTransition(tx, {
            subjectId: row.subject_id,
            event: 'provider.manual_review',
            actorType: 'provider',
            reasonCode: verdict.reasonCode,
            reviewId: review.reviewId,
            set: bumpSeq,
            eventExtras: {
              reviewKind: 'provider_pend',
              reviewId: review.reviewId,
              slaDueAt: review.slaDueAt.toISOString(),
            },
          });
          return;
        }
      }
    },
    { isolation: 'serializable' },
  );
}

/**
 * The poll worker. Backs off 1 s / 5 s / 30 s per ref on the Clock; the third CONSECUTIVE
 * timeout fires T9 → manual_review (never approved, never rejected — a provider that stops
 * answering is not evidence about the customer).
 *
 * The consecutive-timeout counter is in-memory (plan: a worker restart resets it; the
 * alternative is a schema column for what is worker state).
 */
export function createVerdictPoller(deps: KycDeps): {
  tick(limit?: number): Promise<{ polled: number; verdicts: number; timeouts: number }>;
} {
  const state = new Map<string, { timeouts: number; nextAtMs: number }>();
  const BACKOFF_MS = [1_000, 5_000, 30_000] as const;

  return {
    async tick(limit = 50) {
      // manual_review is swept too: a vendor resolving its own pend surfaces as the next
      // polled verdict, and v1 is poll-only (production adds the webhook, same entry point).
      const { rows } = await query<{ subject_id: string; provider_ref: string }>(
        `SELECT subject_id, provider_ref FROM kyc_profiles
          WHERE status IN ('pending', 'manual_review')
            AND provider_name = $1 AND provider_ref IS NOT NULL
          ORDER BY updated_at LIMIT $2`,
        [deps.provider.name, limit],
      );
      let polled = 0;
      let verdicts = 0;
      let timeouts = 0;
      for (const row of rows) {
        const s = state.get(row.provider_ref) ?? { timeouts: 0, nextAtMs: 0 };
        if (deps.clock.nowMs() < s.nextAtMs) continue;
        polled += 1;
        try {
          const verdict = await deps.provider.poll(row.provider_ref);
          state.delete(row.provider_ref); // any answer resets the consecutive count
          if (verdict.outcome !== 'pending') verdicts += 1;
          await applyProviderVerdict(verdict, deps);
        } catch {
          timeouts += 1;
          s.timeouts += 1;
          s.nextAtMs =
            deps.clock.nowMs() + (BACKOFF_MS[Math.min(s.timeouts, 3) - 1] ?? 30_000);
          state.set(row.provider_ref, s);
          if (s.timeouts >= 3) {
            state.delete(row.provider_ref);
            await withTransaction(
              async (tx) => {
                const review = await openReview(tx, {
                  subjectId: row.subject_id,
                  kind: 'provider_timeout',
                  clock: deps.clock,
                });
                await applyTransition(tx, {
                  subjectId: row.subject_id,
                  event: 'provider.timeout',
                  actorType: 'system',
                  reasonCode: 'provider_timeout',
                  reviewId: review.reviewId,
                  eventExtras: {
                    reviewKind: 'provider_timeout',
                    reviewId: review.reviewId,
                    slaDueAt: review.slaDueAt.toISOString(),
                  },
                });
              },
              { isolation: 'serializable' },
            );
          }
        }
      }
      return { polled, verdicts, timeouts };
    },
  };
}

/** Unknown-subject guard used by routes; re-exported for symmetry with the spec's surface. */
export async function assertSubjectExists(subjectId: SubjectId): Promise<void> {
  const { rows } = await query(`SELECT 1 FROM kyc_profiles WHERE subject_id = $1`, [subjectId]);
  if (rows.length === 0) throw new SubjectNotFoundError(subjectId);
}
