/**
 * Split 03 — the evidence writers: `sanctions_screenings` rows, `kyc_reviews`, `aml_cases`.
 * All take a `Tx` so evidence commits with whatever decision it justifies.
 */
import type { Clock } from '@app/clock';
import { newId } from '@app/core';
import type { Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import type { ScreeningOutcome } from './types.ts';

export interface ScreeningRowInput {
  /** Pre-minted scr_* id, when the caller must know it before the row commits. */
  id?: string;
  context: 'onboarding' | 'list_refresh' | 'movement';
  subjectId?: string | null;
  counterpartyKind: string;
  counterpartyRef?: string | null;
  queryFingerprint: Buffer;
  outcome: ScreeningOutcome;
  refId?: string | null;
  amountCents?: number | null;
  cached?: boolean;
  latencyMs: number;
  screenerName: string;
  at: Date;
}

export async function insertScreeningRow(tx: Tx, input: ScreeningRowInput): Promise<string> {
  const id = input.id ?? newId('scr');
  const o = input.outcome;
  await tx.query(
    `INSERT INTO sanctions_screenings
       (id, context, subject_id, counterparty_kind, counterparty_ref, query_fingerprint,
        list_version, decision, score, matched_list, matched_entry_id, ref_id, amount_cents,
        cached, latency_ms, screener_name, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [
      id,
      input.context,
      input.subjectId ?? null,
      input.counterpartyKind,
      input.counterpartyRef ?? null,
      input.queryFingerprint,
      o.listVersion,
      o.decision,
      o.decision === 'clear' ? null : o.score,
      o.decision === 'clear' ? null : o.matchedList,
      o.decision === 'clear' ? null : o.matchedEntryId,
      input.refId ?? null,
      input.amountCents ?? null,
      input.cached ?? false,
      Math.max(0, Math.round(input.latencyMs)),
      input.screenerName,
      input.at,
    ],
  );
  return id;
}

export type ReviewKind = 'provider_pend' | 'provider_timeout' | 'sanctions_fuzzy' | 'sanctions_hit';

const REVIEW_SLA_MS: Record<ReviewKind, number> = {
  provider_pend: 24 * 3600_000,
  provider_timeout: 24 * 3600_000,
  sanctions_fuzzy: 4 * 3600_000,
  sanctions_hit: 4 * 3600_000,
};

export function reviewApprovalsFor(kind: ReviewKind): number {
  return kind === 'sanctions_fuzzy' || kind === 'sanctions_hit' ? 2 : 1;
}

export async function openReview(
  tx: Tx,
  input: { subjectId: string; kind: ReviewKind; screeningId?: string; clock: Clock },
): Promise<{ reviewId: string; slaDueAt: Date; requiredApprovals: number }> {
  const reviewId = newId('kyr');
  const slaDueAt = new Date(input.clock.nowMs() + REVIEW_SLA_MS[input.kind]);
  const requiredApprovals = reviewApprovalsFor(input.kind);
  await tx.query(
    `INSERT INTO kyc_reviews (id, subject_id, kind, required_approvals, screening_id, sla_due_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [reviewId, input.subjectId, input.kind, requiredApprovals, input.screeningId ?? null, slaDueAt],
  );
  return { reviewId, slaDueAt, requiredApprovals };
}

export async function openAmlCase(
  tx: Tx,
  input: { subjectId: string; trigger: string; screeningId?: string },
): Promise<string> {
  const caseId = newId('aml');
  await tx.query(
    `INSERT INTO aml_cases (id, subject_id, trigger, screening_id) VALUES ($1, $2, $3, $4)`,
    [caseId, input.subjectId, input.trigger, input.screeningId ?? null],
  );
  await enqueueEvent(tx, {
    type: 'aml.case_opened',
    aggregateId: input.subjectId,
    payload: { caseId, trigger: input.trigger, screeningId: input.screeningId ?? null },
  });
  return caseId;
}
