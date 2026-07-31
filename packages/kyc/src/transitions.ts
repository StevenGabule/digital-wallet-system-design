/**
 * Split 03 §6.2 — the state machine. One table, one applier.
 *
 * Every transition runs inside one `withTransaction`: `FOR UPDATE` on the profile row,
 * legality check against the table, `UPDATE`, history INSERT, `enqueueEvent`. Never a status
 * update without a history row, never an event outside the transaction. A refused transition
 * writes nothing and throws `InvalidKycTransitionError`.
 */
import { correlationId } from '@app/core';
import type { Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { InvalidKycTransitionError, SubjectNotFoundError } from './errors.ts';
import type { KycStatus, KycSubjectType } from './types.ts';

export type KycActorType = 'system' | 'subject' | 'provider' | 'screener' | 'agent';

export type TransitionEvent =
  | 'profile.created'
  | 'cip.submitted'
  | 'application.submitted'
  | 'screening.hit'
  | 'screening.fuzzy'
  | 'provider.approved'
  | 'provider.rejected'
  | 'provider.manual_review'
  | 'provider.timeout'
  | 'review.approved'
  | 'review.rejected'
  | 'admin.suspend'
  | 'admin.reinstate'
  | 'admin.reopen';

/**
 * §6.2 T2–T17 (T1 is the INSERT in `openProfile`, not an UPDATE). `(event, from) → to` is
 * the whole legality relation; anything not in this list throws and writes nothing.
 */
export const TRANSITIONS: readonly { event: TransitionEvent; from: KycStatus; to: KycStatus }[] = [
  { event: 'cip.submitted', from: 'unverified', to: 'unverified' }, // T2
  { event: 'application.submitted', from: 'unverified', to: 'pending' }, // T3
  { event: 'screening.hit', from: 'unverified', to: 'rejected' }, // T4
  { event: 'screening.fuzzy', from: 'unverified', to: 'manual_review' }, // T5
  { event: 'provider.approved', from: 'pending', to: 'approved' }, // T6
  { event: 'provider.rejected', from: 'pending', to: 'rejected' }, // T7
  { event: 'provider.manual_review', from: 'pending', to: 'manual_review' }, // T8
  { event: 'provider.timeout', from: 'pending', to: 'manual_review' }, // T9
  { event: 'review.approved', from: 'manual_review', to: 'approved' }, // T10
  { event: 'review.rejected', from: 'manual_review', to: 'rejected' }, // T11
  { event: 'screening.hit', from: 'approved', to: 'suspended' }, // T12
  { event: 'screening.fuzzy', from: 'approved', to: 'suspended' }, // T13
  { event: 'admin.suspend', from: 'approved', to: 'suspended' }, // T14
  { event: 'review.approved', from: 'suspended', to: 'approved' }, // T15 (review path)
  { event: 'admin.reinstate', from: 'suspended', to: 'approved' }, // T15 (admin path)
  { event: 'review.rejected', from: 'suspended', to: 'rejected' }, // T16
  { event: 'admin.reopen', from: 'rejected', to: 'unverified' }, // T17
];

export interface ProfileRow {
  subject_id: string;
  subject_type: KycSubjectType;
  status: KycStatus;
  status_reason: string | null;
  attempt: number;
  provider_name: string | null;
  provider_ref: string | null;
  provider_verdict_seq: number;
  screened_list_version: string | null;
  submitted_at: Date | null;
  decided_at: Date | null;
  updated_at: Date;
}

export interface TransitionArgs {
  subjectId: string;
  event: TransitionEvent;
  actorType: KycActorType;
  actorId?: string;
  /** Reason CODE only — never free text, never user-visible. */
  reasonCode?: string;
  reviewId?: string;
  screeningId?: string;
  /** Column patches applied atomically with the status UPDATE. `null` clears. */
  set?: Partial<{
    providerName: string | null;
    providerRef: string | null;
    providerVerdictSeq: number;
    screenedListVersion: string;
    screenedAt: Date;
    submittedAt: Date;
    attempt: number;
    decidedAt: Date | null;
  }>;
  /** Extra payload fields for the emitted kyc.* event (e.g. reviewKind, slaDueAt). */
  eventExtras?: Record<string, unknown>;
}

/** §7 — which outbox event a transition emits. A transition not listed emits nothing. */
function statusEvent(
  event: TransitionEvent,
  to: KycStatus,
  actorType: KycActorType,
  row: ProfileRow,
  args: TransitionArgs,
): { type: string; payload: Record<string, unknown> } | undefined {
  switch (event) {
    case 'application.submitted':
      return {
        type: 'kyc.submitted',
        payload: {
          subjectType: row.subject_type,
          attempt: row.attempt,
          providerName: args.set?.providerName ?? row.provider_name,
        },
      };
    case 'provider.approved':
    case 'review.approved':
    case 'admin.reinstate':
      // Reaching `approved` FROM `suspended` is a reinstatement (T15), not a first approval.
      return row.status === 'suspended'
        ? { type: 'kyc.reinstated', payload: { subjectType: row.subject_type } }
        : {
            type: 'kyc.approved',
            payload: {
              subjectType: row.subject_type,
              attempt: row.attempt,
              decidedBy: actorType === 'provider' ? 'provider' : 'agent',
            },
          };
    case 'provider.rejected':
    case 'review.rejected':
    case 'screening.hit':
      if (to === 'rejected') {
        return {
          type: 'kyc.rejected',
          payload: {
            subjectType: row.subject_type,
            attempt: row.attempt,
            reasonCode: args.reasonCode ?? null,
          },
        };
      }
      // screening.hit on an approved subject → suspended (T12).
      return {
        type: 'kyc.suspended',
        payload: { subjectType: row.subject_type, reasonCode: args.reasonCode ?? null },
      };
    case 'provider.manual_review':
    case 'provider.timeout':
      return {
        type: 'kyc.review_required',
        payload: { subjectType: row.subject_type, ...args.eventExtras },
      };
    case 'screening.fuzzy':
      return to === 'manual_review'
        ? {
            type: 'kyc.review_required',
            payload: { subjectType: row.subject_type, ...args.eventExtras },
          }
        : {
            type: 'kyc.suspended',
            payload: { subjectType: row.subject_type, reasonCode: args.reasonCode ?? null },
          };
    case 'admin.suspend':
      return {
        type: 'kyc.suspended',
        payload: { subjectType: row.subject_type, reasonCode: args.reasonCode ?? null },
      };
    default:
      return undefined; // cip.submitted, admin.reopen: history row only (§7 lists no event)
  }
}

const SET_COLUMNS: Record<string, string> = {
  providerName: 'provider_name',
  providerRef: 'provider_ref',
  providerVerdictSeq: 'provider_verdict_seq',
  screenedListVersion: 'screened_list_version',
  screenedAt: 'screened_at',
  submittedAt: 'submitted_at',
  attempt: 'attempt',
  decidedAt: 'decided_at',
};

/**
 * Lock → legality → UPDATE → history → event, all on the caller's Tx. Returns the applied
 * pair so callers can branch without re-reading.
 */
export async function applyTransition(
  tx: Tx,
  args: TransitionArgs,
): Promise<{ from: KycStatus; to: KycStatus; row: ProfileRow }> {
  const { rows } = await tx.query<ProfileRow>(
    `SELECT * FROM kyc_profiles WHERE subject_id = $1 FOR UPDATE`,
    [args.subjectId],
  );
  const row = rows[0];
  if (row === undefined) throw new SubjectNotFoundError(args.subjectId);

  const legal = TRANSITIONS.find((t) => t.event === args.event && t.from === row.status);
  if (legal === undefined) {
    throw new InvalidKycTransitionError({ event: args.event, from: row.status });
  }
  const to = legal.to;

  // Column patch. decided_at is stamped for terminal decisions unless the caller patched it —
  // with the DATABASE clock (02's lesson: app-clock skew must change nothing in rows).
  const set = { ...args.set };
  const assignments: string[] = [
    `status = $2`,
    `status_reason = $3`,
    `updated_at = now()`,
  ];
  if (set.decidedAt === undefined && (to === 'approved' || to === 'rejected')) {
    assignments.push(`decided_at = now()`);
  }
  const params: unknown[] = [args.subjectId, to, args.reasonCode ?? null];
  for (const [key, value] of Object.entries(set)) {
    const column = SET_COLUMNS[key];
    if (column === undefined) throw new Error(`applyTransition: unknown set key ${key}`);
    params.push(value);
    assignments.push(`${column} = $${params.length}`);
  }
  await tx.query(`UPDATE kyc_profiles SET ${assignments.join(', ')} WHERE subject_id = $1`, params);

  await tx.query(
    `INSERT INTO kyc_status_history
       (subject_id, from_status, to_status, event, actor_type, actor_id, reason_code,
        review_id, screening_id, correlation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      args.subjectId,
      row.status,
      to,
      args.event,
      args.actorType,
      args.actorId ?? null,
      args.reasonCode ?? null,
      args.reviewId ?? null,
      args.screeningId ?? null,
      correlationId(),
    ],
  );

  const event = statusEvent(args.event, to, args.actorType, row, args);
  if (event !== undefined) {
    await enqueueEvent(tx, {
      type: event.type,
      aggregateId: args.subjectId,
      payload: event.payload,
    });
  }

  return { from: row.status, to, row };
}
