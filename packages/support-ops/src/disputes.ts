/**
 * Split 10 §6.5/§6.6 — one table, one transition table, one deadline sweeper, both sources.
 * Chargebacks arrive on 05's shipped T11 relay (plan D3): 05 already parked the ledger
 * effect for a SETTLED saga and handed the fact to 10 — the ingestion posts the reversal.
 */
import type { Principal } from '@app/auth';
import { AppError, ConflictError, correlationId, newId, type Money } from '@app/core';
import { getConfig } from '@app/config';
import { query, withTransaction, type Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { writeAudit } from './audit.ts';
import { freezeAccount } from './freeze.ts';
import { executeReversal, loadGroupLegs } from './reversals.ts';
import {
  transitionAllowed,
  DISPUTE_REASON_CODES,
  type ActorKind,
  type DisputeResolution,
  type DisputeSource,
  type DisputeStatus,
} from './transitions.ts';

export interface Dispute {
  id: string;
  source: DisputeSource;
  status: DisputeStatus;
  resolution: DisputeResolution | null;
  claimantUserId: string | null;
  subjectRefId: string;
  subjectTxnId: string;
  subjectAccountId: string;
  amountCents: number;
  reasonCode: string;
  networkCaseId: string | null;
  respondByAt: Date | null;
  assignedAgentId: string | null;
  openedAt: Date;
}

export interface DisputeRow {
  id: string; source: DisputeSource; status: DisputeStatus; resolution: DisputeResolution | null;
  claimant_user_id: string | null; subject_ref_id: string; subject_txn_id: string;
  subject_account_id: string; amount_cents: string; reason_code: string;
  network_case_id: string | null; respond_by_at: Date | null; assigned_agent_id: string | null;
  opened_at: Date;
}

export const mapDispute = (r: DisputeRow): Dispute => ({
  id: r.id,
  source: r.source,
  status: r.status,
  resolution: r.resolution,
  claimantUserId: r.claimant_user_id,
  subjectRefId: r.subject_ref_id,
  subjectTxnId: r.subject_txn_id,
  subjectAccountId: r.subject_account_id,
  amountCents: Number(r.amount_cents),
  reasonCode: r.reason_code,
  networkCaseId: r.network_case_id,
  respondByAt: r.respond_by_at,
  assignedAgentId: r.assigned_agent_id,
  openedAt: r.opened_at,
});

export type SupportActor =
  | { kind: 'user'; principal: Principal }
  | { kind: 'agent'; principal: Principal }
  | { kind: 'system'; serviceId: string };

const actorId = (a: SupportActor): string => (a.kind === 'system' ? a.serviceId : a.principal.userId);
const actorKind = (a: SupportActor): ActorKind => a.kind;

async function recordTransition(
  tx: Tx,
  dispute: DisputeRow,
  to: DisputeStatus,
  actor: SupportActor,
  reasonCode: string,
  reasonText?: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO dispute_transitions (dispute_id, from_status, to_status, actor_kind, actor_id, reason_code, reason_text)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [dispute.id, dispute.status, to, actorKind(actor), actorId(actor), reasonCode, reasonText ?? null],
  );
  await enqueueEvent(tx, {
    type: 'dispute.status_changed',
    aggregateId: dispute.id,
    payload: {
      disputeId: dispute.id,
      fromStatus: dispute.status,
      toStatus: to,
      actorKind: actorKind(actor),
      actorId: actorId(actor),
      reasonCode,
    },
  });
}

export async function lockDispute(tx: Tx, disputeId: string): Promise<DisputeRow> {
  const { rows } = await tx.query<DisputeRow>(`SELECT * FROM disputes WHERE id = $1 FOR UPDATE`, [disputeId]);
  const row = rows[0];
  if (row === undefined) {
    throw new AppError({ code: 'not_found', httpStatus: 404, message: 'no such dispute' });
  }
  return row;
}

// ── §6.6 row 1: customer-initiated ─────────────────────────────────────────────────────────

export async function openCustomerDispute(
  tx: Tx,
  p: Principal,
  input: { refId: string; reasonCode: string; reasonText?: string },
): Promise<{ dispute: Dispute; created: boolean }> {
  if (!DISPUTE_REASON_CODES.includes(input.reasonCode as (typeof DISPUTE_REASON_CODES)[number])) {
    throw new AppError({ code: 'invalid_reason_code', httpStatus: 422, message: 'unknown reason code' });
  }
  const { rows: headers } = await tx.query<{
    id: string; amount_cents: string; status: string; created_at: Date;
  }>(`SELECT id, amount_cents::text AS amount_cents, status, created_at FROM transactions WHERE ref_id = $1`, [
    input.refId,
  ]);
  const header = headers[0];
  if (header === undefined) {
    throw new AppError({ code: 'transaction_not_found', httpStatus: 404, message: 'no such transaction' });
  }
  // Split 16 §6.1: a card movement is disputed with the network, never reversed in our ledger.
  const movement = await cardMovementByRef(tx, input.refId);
  if (movement !== undefined) return openCardholderDispute(tx, p, input, header, movement);
  // The caller must be a party — the leg on THEIR wallet is the subject.
  const legs = await loadGroupLegs(tx, input.refId);
  const mine = legs.find((l) => l.accountKind === 'user_wallet');
  const { rows: owned } = await tx.query<{ id: string }>(
    `SELECT id FROM accounts WHERE id = $1 AND owner_id = $2`,
    [mine?.accountId ?? '', p.userId],
  );
  if (mine === undefined || owned.length === 0) {
    throw new AppError({ code: 'not_your_transaction', httpStatus: 403, message: 'not a party to this transaction' });
  }
  const windowDays = getConfig().support.disputeFilingWindowDays;
  if (Date.now() - header.created_at.getTime() > windowDays * 86_400_000) {
    throw new ConflictError('dispute_window_expired', `disputes must be filed within ${windowDays} days`);
  }
  if (header.status === 'reversed') {
    throw new ConflictError('already_reversed', 'this transaction is already fully reversed');
  }

  const { rows } = await tx.query<DisputeRow>(
    `INSERT INTO disputes
       (id, source, claimant_user_id, subject_ref_id, subject_txn_id, subject_account_id,
        amount_cents, reason_code, reason_text)
     VALUES ($1, 'customer', $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (subject_ref_id, claimant_user_id) WHERE source = 'customer' AND status <> 'closed'
     DO NOTHING
     RETURNING *`,
    [
      newId('dsp'), p.userId, input.refId, header.id, mine.accountId,
      header.amount_cents, input.reasonCode, input.reasonText ?? null,
    ],
  );
  if (rows[0] === undefined) {
    const { rows: existing } = await tx.query<DisputeRow>(
      `SELECT * FROM disputes WHERE subject_ref_id = $1 AND claimant_user_id = $2
        AND source = 'customer' AND status <> 'closed'`,
      [input.refId, p.userId],
    );
    return { dispute: mapDispute(existing[0] as DisputeRow), created: false };
  }
  const dispute = rows[0];
  await enqueueEvent(tx, {
    type: 'dispute.opened',
    aggregateId: dispute.id,
    payload: {
      disputeId: dispute.id,
      source: 'customer',
      subjectRefId: input.refId,
      subjectTxnId: header.id,
      claimantUserId: p.userId,
      userId: p.userId, // 09's notifier subject
      amountCents: Number(header.amount_cents),
      reasonCode: input.reasonCode,
      respondByAt: null,
    },
  });
  await writeAudit(tx, {
    correlationId: correlationId(),
    actorKind: 'user',
    actorId: p.userId,
    actorScopes: p.scopes,
    action: 'dispute.open',
    subjectKind: 'dispute',
    subjectId: dispute.id,
    before: null,
    after: { status: 'open', refId: input.refId },
    reasonCode: input.reasonCode,
  });
  return { dispute: mapDispute(dispute), created: true };
}

// ── split 16 §6.1: a cardholder disputing a card purchase ──────────────────────────────────

interface CardMovementRow {
  id: string;
  kind: 'capture' | 'force_capture' | 'refund' | 'chargeback' | 'representment';
  user_id: string;
  wallet_account_id: string;
  amount_cents: string;
  created_at: Date;
}

const DISPUTABLE_CARD_KINDS = new Set(['capture', 'force_capture']);

async function cardMovementByRef(tx: Tx, refId: string): Promise<CardMovementRow | undefined> {
  const { rows } = await tx.query<CardMovementRow>(
    `SELECT ct.id, ct.kind, ct.user_id, c.wallet_account_id, ct.amount_cents::text AS amount_cents, ct.created_at
       FROM card_transactions ct JOIN cards c ON c.id = ct.card_id
      WHERE ct.ref_id = $1`,
    [refId],
  );
  return rows[0];
}

/**
 * The caller must own the card movement, not a wallet leg: a capture that suspense fronted in
 * full has no wallet leg (plan D6). The card's status is ignored, because a fraud dispute
 * usually follows a cancel. `respond_by_at` holds the network's next date: here, the last
 * day a chargeback can be filed.
 */
async function openCardholderDispute(
  tx: Tx,
  p: Principal,
  input: { refId: string; reasonCode: string; reasonText?: string },
  header: { id: string; status: string; created_at: Date },
  movement: CardMovementRow,
): Promise<{ dispute: Dispute; created: boolean }> {
  if (!DISPUTABLE_CARD_KINDS.has(movement.kind)) {
    throw new ConflictError('card_movement_not_disputable', `a card ${movement.kind} cannot be disputed`);
  }
  if (movement.user_id !== p.userId) {
    throw new AppError({ code: 'not_your_transaction', httpStatus: 403, message: 'not a party to this transaction' });
  }
  const windowDays = getConfig().support.disputeFilingWindowDays;
  if (Date.now() - movement.created_at.getTime() > windowDays * 86_400_000) {
    throw new ConflictError('dispute_window_expired', `disputes must be filed within ${windowDays} days`);
  }
  if (header.status === 'reversed') {
    throw new ConflictError('already_reversed', 'this transaction is already fully reversed');
  }
  const live = await liveClaim(tx, input.refId, p.userId);
  if (live !== undefined) return { dispute: mapDispute(live), created: false };

  const filingDays = getConfig().cardIssuing.chargebackFilingDays;
  const respondByAt = new Date(movement.created_at.getTime() + filingDays * 86_400_000);
  const { rows } = await tx.query<DisputeRow>(
    `INSERT INTO disputes
       (id, source, claimant_user_id, subject_ref_id, subject_txn_id, subject_account_id,
        amount_cents, reason_code, reason_text, respond_by_at)
     VALUES ($1, 'cardholder', $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (subject_ref_id, claimant_user_id) WHERE source = 'cardholder' AND status <> 'closed'
     DO NOTHING
     RETURNING *`,
    [
      newId('dsp'), p.userId, input.refId, header.id, movement.wallet_account_id,
      movement.amount_cents, input.reasonCode, input.reasonText ?? null, respondByAt,
    ],
  );
  const dispute = rows[0];
  if (dispute === undefined) {
    return { dispute: mapDispute((await liveClaim(tx, input.refId, p.userId)) as DisputeRow), created: false };
  }
  await enqueueEvent(tx, {
    type: 'dispute.opened',
    aggregateId: dispute.id,
    payload: {
      disputeId: dispute.id,
      source: 'cardholder',
      subjectRefId: input.refId,
      subjectTxnId: header.id,
      claimantUserId: p.userId,
      userId: p.userId,
      amountCents: Number(movement.amount_cents),
      reasonCode: input.reasonCode,
      respondByAt: respondByAt.toISOString(),
    },
  });
  await writeAudit(tx, {
    correlationId: correlationId(),
    actorKind: 'user',
    actorId: p.userId,
    actorScopes: p.scopes,
    action: 'dispute.open',
    subjectKind: 'dispute',
    subjectId: dispute.id,
    before: null,
    after: { status: 'open', refId: input.refId, source: 'cardholder' },
    reasonCode: input.reasonCode,
  });
  return { dispute: mapDispute(dispute), created: true };
}

/** Any source: a purchase disputed as `customer` before split 16 stays that dispute. */
async function liveClaim(tx: Tx, refId: string, userId: string): Promise<DisputeRow | undefined> {
  const { rows } = await tx.query<DisputeRow>(
    `SELECT * FROM disputes
      WHERE subject_ref_id = $1 AND claimant_user_id = $2 AND status <> 'closed'
      ORDER BY opened_at LIMIT 1`,
    [refId, userId],
  );
  return rows[0];
}

export interface FilingEvidence {
  evidenceId: string;
  sha256: string;
  contentType: string;
}

/**
 * Split 16 (plan D4): the evidence a chargeback filing sends, by reference only. The processor
 * receives ids and hashes, never notes or object keys. Read outside any transaction, because
 * the processor call it feeds is made outside one.
 */
export async function evidenceForFiling(q: Pick<Tx, 'query'>, disputeId: string): Promise<FilingEvidence[]> {
  const { rows } = await q.query<{ id: string; sha256: string; content_type: string }>(
    `SELECT id, sha256, content_type FROM dispute_evidence WHERE dispute_id = $1 ORDER BY created_at, id`,
    [disputeId],
  );
  return rows.map((r) => ({ evidenceId: r.id, sha256: r.sha256, contentType: r.content_type }));
}

/** Split 16 §6.3: tx2 stamps what the network now holds, as 10's representment does. */
export async function markEvidenceSubmitted(tx: Tx, disputeId: string): Promise<void> {
  await tx.query(
    `UPDATE dispute_evidence SET submitted_to_network_at = now()
      WHERE dispute_id = $1 AND submitted_to_network_at IS NULL`,
    [disputeId],
  );
}

// ── §6.5 network-initiated, off 05's relay ────────────────────────────────────────────────

export interface CardNetworkChargebackEvent {
  providerEventId: string;
  networkCaseId: string;
  originalRefId: string;
  txnId: string;
  userId: string;
  amountCents: Money;
  networkReasonCode: string;
  respondByAt: string | null;
  receivedAt: string;
}

export async function ingestChargeback(
  tx: Tx,
  event: CardNetworkChargebackEvent,
): Promise<Dispute> {
  const respondBy =
    event.respondByAt !== null
      ? new Date(event.respondByAt)
      : new Date(
          Date.parse(event.receivedAt) +
            getConfig().support.chargebackDefaultResponseDays * 86_400_000,
        );

  const legs = await loadGroupLegs(tx, event.originalRefId);
  if (legs.length === 0) {
    // §8 failure 9: the original is unreadable (archived). Open the dispute, page, post nothing.
    throw new ConflictError('original_not_reversible', 'the original group is not readable');
  }
  const walletLeg = legs.find((l) => l.accountKind === 'user_wallet');

  const { rows } = await tx.query<DisputeRow>(
    `INSERT INTO disputes
       (id, source, claimant_user_id, subject_ref_id, subject_txn_id, subject_account_id,
        amount_cents, reason_code, network_case_id, network_reason_code, respond_by_at)
     VALUES ($1, 'network', $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (network_case_id) WHERE network_case_id IS NOT NULL DO NOTHING
     RETURNING *`,
    [
      newId('dsp'), event.userId, event.originalRefId, event.txnId,
      walletLeg?.accountId ?? '', Number(event.amountCents), 'network_chargeback',
      event.networkCaseId, event.networkReasonCode, respondBy,
    ],
  );
  if (rows[0] === undefined) {
    // A network resend: return the existing case, post nothing (§8 failure 8).
    const { rows: existing } = await tx.query<DisputeRow>(
      `SELECT * FROM disputes WHERE network_case_id = $1`,
      [event.networkCaseId],
    );
    const found = existing[0] as DisputeRow;
    if (found.source !== 'network') {
      // Split 16: the case id belongs to a cardholder chargeback the platform filed. Never hand
      // that dispute to the acquiring path.
      throw new ConflictError('network_case_conflict', 'the case id belongs to another kind of dispute');
    }
    return mapDispute(found);
  }
  const dispute = rows[0];

  // §6.5 step 2: post the reversal IMMEDIATELY, as system, bypassing four-eyes — the
  // network has already taken the money and the ledger is wrong until this posts.
  const { rows: requests } = await tx.query<{ id: string }>(
    `INSERT INTO reversal_requests
       (id, shape, original_ref_id, dispute_id, amount_cents, requires_approval,
        requested_by_agent_id, requested_by_scopes, expires_at, reason_code)
     VALUES ($1, 'full_reversal', $2, $3, $4, false, 'system:chargeback', '{}',
             now() + interval '1 hour', 'network_chargeback')
     RETURNING id`,
    [newId('rvr'), event.originalRefId, dispute.id, Number(event.amountCents)],
  );
  const executed = await executeReversal(tx, requests[0]?.id as string, {
    actorId: 'system:chargeback',
    disputeId: dispute.id,
  });

  // §6.5 step 3: freeze only when the wallet could not cover — a covered chargeback is a
  // dispute, not a fraud signal.
  if (executed.suspensePositionId !== null && walletLeg !== undefined) {
    await freezeAccount(tx, { kind: 'system', serviceId: 'support:chargeback' }, {
      accountId: walletLeg.accountId,
      origin: 'dispute',
      reasonCode: 'chargeback_received',
    });
  }

  await enqueueEvent(tx, {
    type: 'chargeback.received',
    aggregateId: dispute.id,
    payload: {
      disputeId: dispute.id,
      networkCaseId: event.networkCaseId,
      originalRefId: event.originalRefId,
      reversalRefId: executed.reversalRefId,
      amountCents: Number(event.amountCents),
      networkReasonCode: event.networkReasonCode,
      suspensePositionId: executed.suspensePositionId,
    },
  });
  await enqueueEvent(tx, {
    type: 'dispute.opened',
    aggregateId: dispute.id,
    payload: {
      disputeId: dispute.id,
      source: 'network',
      subjectRefId: event.originalRefId,
      subjectTxnId: event.txnId,
      claimantUserId: event.userId,
      userId: event.userId,
      amountCents: Number(event.amountCents),
      reasonCode: event.networkReasonCode,
      respondByAt: respondBy.toISOString(),
    },
  });
  return mapDispute(dispute);
}

/** The network's verdict on a submitted representment. */
export async function ingestChargebackOutcome(
  tx: Tx,
  event: { providerEventId: string; networkCaseId: string; outcome: 'reversed' | 'upheld' },
): Promise<Dispute> {
  // Split 16: a filed cardholder dispute carries the card processor's case id too, and only
  // its representment (14's webhook) or the deadline sweeper may resolve it.
  const { rows } = await tx.query<DisputeRow>(
    `SELECT * FROM disputes WHERE network_case_id = $1 AND source = 'network' FOR UPDATE`,
    [event.networkCaseId],
  );
  const dispute = rows[0];
  if (dispute === undefined) {
    throw new AppError({ code: 'not_found', httpStatus: 404, message: 'no such network case' });
  }
  if (dispute.status !== 'evidence_submitted') return mapDispute(dispute); // resend / stale

  if (event.outcome === 'reversed') {
    // §6.6: representment_restore reverses the INGESTION REVERSAL, not the original.
    const { rows: ingestion } = await tx.query<{ executed_ref_id: string }>(
      `SELECT executed_ref_id FROM reversal_requests
        WHERE dispute_id = $1 AND shape = 'full_reversal' AND status = 'executed'
        ORDER BY requested_at LIMIT 1`,
      [dispute.id],
    );
    const { rows: restores } = await tx.query<{ id: string }>(
      `INSERT INTO reversal_requests
         (id, shape, original_ref_id, dispute_id, amount_cents, requires_approval,
          requested_by_agent_id, requested_by_scopes, expires_at, reason_code)
       VALUES ($1, 'representment_restore', $2, $3, $4, false, 'system:chargeback', '{}',
               now() + interval '1 hour', 'representment_won')
       RETURNING id`,
      [newId('rvr'), ingestion[0]?.executed_ref_id, dispute.id, Number(dispute.amount_cents)],
    );
    await executeReversal(tx, restores[0]?.id as string, { actorId: 'system:chargeback' });
  }

  const to: DisputeStatus = event.outcome === 'reversed' ? 'won' : 'lost';
  const resolution: DisputeResolution = event.outcome === 'reversed' ? 'network_reversed' : 'network_upheld';
  await recordTransition(tx, dispute, to, { kind: 'system', serviceId: 'support:chargeback' }, resolution);
  await tx.query(
    `UPDATE disputes SET status = $2, resolution = $3, resolved_at = now(), updated_at = now()
      WHERE id = $1`,
    [dispute.id, to, resolution],
  );
  await closeIfSettled(tx, dispute.id);
  const { rows: fresh } = await tx.query<DisputeRow>(`SELECT * FROM disputes WHERE id = $1`, [dispute.id]);
  return mapDispute(fresh[0] as DisputeRow);
}

// ── agent/user transitions ────────────────────────────────────────────────────────────────

export async function transitionDispute(
  tx: Tx,
  actor: SupportActor,
  disputeId: string,
  to: DisputeStatus,
  input: {
    reasonCode: string;
    reasonText?: string;
    /** Split 16 §6.2: the cardholder rows name their own resolution (network_reversed, …). */
    resolution?: DisputeResolution;
  },
): Promise<Dispute> {
  const dispute = await lockDispute(tx, disputeId);
  if (!transitionAllowed(dispute.status, to, actorKind(actor), dispute.source)) {
    throw new ConflictError('illegal_transition', `${dispute.status} → ${to} is not a legal move`);
  }
  if (to === 'lost' && actor.kind === 'agent') {
    // §6.6: an agent upholding a customer claim needs a reversal request to exist.
    const { rows } = await tx.query(
      `SELECT 1 FROM reversal_requests WHERE dispute_id = $1`,
      [disputeId],
    );
    if (rows.length === 0) {
      throw new ConflictError('evidence_required', 'uphold requires a reversal request for this dispute');
    }
  }
  if (dispute.source === 'cardholder' && to === 'won' && actor.kind === 'agent') {
    // §6.2: a denial cannot strand a chargeback the network may be about to accept.
    const { rows } = await tx.query(
      `SELECT 1 FROM card_chargebacks WHERE dispute_id = $1 AND status IN ('pending_approval', 'approved')`,
      [disputeId],
    );
    if (rows.length > 0) {
      throw new ConflictError('chargeback_in_progress', 'resolve the pending chargeback before denying the claim');
    }
  }
  // A cardholder filing checks its deadline at request time (16 §6.3). Once the processor has
  // accepted, the network holds the chargeback, so a re-drive after the deadline must post.
  if (
    to === 'evidence_submitted' &&
    dispute.source !== 'cardholder' &&
    dispute.respond_by_at !== null &&
    dispute.respond_by_at.getTime() <= Date.now()
  ) {
    throw new ConflictError('response_window_expired', 'the representment window has closed');
  }

  const resolution: DisputeResolution | null =
    input.resolution !== undefined ? input.resolution
    : to === 'won' ? 'denied'
    : to === 'lost' && actor.kind === 'agent' ? (Number(dispute.amount_cents) > 0 ? 'reversed_full' : 'reversed_full')
    : to === 'closed' && actor.kind === 'user' ? 'withdrawn'
    : null;

  await recordTransition(tx, dispute, to, actor, input.reasonCode, input.reasonText);
  const { rows: updated } = await tx.query<DisputeRow>(
    `UPDATE disputes
        SET status = $2::dispute_status,
            resolution = COALESCE($3::dispute_resolution, resolution),
            resolved_at = CASE WHEN $2::text IN ('won','lost') THEN now() ELSE resolved_at END,
            closed_at   = CASE WHEN $2::text = 'closed' THEN now() ELSE closed_at END,
            updated_at  = now()
      WHERE id = $1 RETURNING *`,
    [disputeId, to, resolution],
  );
  await writeAudit(tx, {
    correlationId: correlationId(),
    actorKind: actorKind(actor),
    actorId: actorId(actor),
    actorScopes: actor.kind === 'system' ? [] : actor.principal.scopes,
    action: 'dispute.transition',
    subjectKind: 'dispute',
    subjectId: disputeId,
    before: { status: dispute.status },
    after: { status: to, resolution },
    reasonCode: input.reasonCode,
  });
  if (to === 'won' || to === 'lost') {
    await closeIfSettled(tx, disputeId);
    const { rows: fresh } = await tx.query<DisputeRow>(`SELECT * FROM disputes WHERE id = $1`, [disputeId]);
    return mapDispute(fresh[0] as DisputeRow);
  }
  return mapDispute(updated[0] as DisputeRow);
}

/** §6.6's last row: closed means every implied posting committed. */
export async function closeIfSettled(tx: Tx, disputeId: string): Promise<void> {
  const { rows } = await tx.query<DisputeRow>(
    `SELECT * FROM disputes WHERE id = $1 FOR UPDATE`,
    [disputeId],
  );
  const dispute = rows[0];
  if (dispute === undefined || (dispute.status !== 'won' && dispute.status !== 'lost')) return;
  const { rows: pending } = await tx.query(
    `SELECT 1 FROM reversal_requests WHERE dispute_id = $1 AND status IN ('pending_approval', 'approved')`,
    [disputeId],
  );
  if (pending.length > 0) return; // still owes a posting — stays won/lost
  const amountReversedCents =
    dispute.source === 'cardholder' ? await cardholderReversedCents(tx, disputeId) : Number(dispute.amount_cents);
  await recordTransition(
    tx,
    dispute,
    'closed',
    { kind: 'system', serviceId: 'support:lifecycle' },
    'settled',
  );
  await tx.query(
    `UPDATE disputes SET status = 'closed', closed_at = now(), updated_at = now() WHERE id = $1`,
    [disputeId],
  );
  await enqueueEvent(tx, {
    type: 'dispute.resolved',
    aggregateId: disputeId,
    payload: {
      disputeId,
      resolution: dispute.resolution,
      userId: dispute.claimant_user_id,
      amountReversedCents,
    },
  });
}

/** Split 16: what the cardholder kept, the chargeback less any representment. */
async function cardholderReversedCents(tx: Tx, disputeId: string): Promise<number> {
  const { rows } = await tx.query<{ kept: string }>(
    `SELECT (cb.amount_cents - COALESCE(r.amount_cents, 0))::text AS kept
       FROM card_chargebacks cb
       LEFT JOIN card_transactions r ON r.id = cb.representment_card_txn_id
      WHERE cb.dispute_id = $1 AND cb.status IN ('filed', 'represented')`,
    [disputeId],
  );
  return Math.max(0, Number(rows[0]?.kept ?? 0));
}

export async function assignDispute(
  tx: Tx,
  p: Principal,
  disputeId: string,
  agentId: string,
): Promise<Dispute> {
  const dispute = await lockDispute(tx, disputeId);
  if (dispute.status === 'closed') throw new ConflictError('dispute_closed', 'the dispute is closed');
  const { rows } = await tx.query<DisputeRow>(
    `UPDATE disputes SET assigned_agent_id = $2,
            status = CASE WHEN status = 'open' THEN 'under_review'::dispute_status ELSE status END,
            updated_at = now()
      WHERE id = $1 RETURNING *`,
    [disputeId, agentId],
  );
  if (dispute.status === 'open') {
    await recordTransition(tx, dispute, 'under_review', { kind: 'agent', principal: p }, 'assigned');
  }
  await writeAudit(tx, {
    correlationId: correlationId(),
    actorKind: 'agent',
    actorId: p.userId,
    actorScopes: p.scopes,
    action: 'dispute.assign',
    subjectKind: 'dispute',
    subjectId: disputeId,
    before: { assignedAgentId: dispute.assigned_agent_id },
    after: { assignedAgentId: agentId },
  });
  return mapDispute(rows[0] as DisputeRow);
}

const EVIDENCE_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'text/plain']);

export async function attachEvidence(
  tx: Tx,
  actor: SupportActor,
  disputeId: string,
  artifact: { s3Key: string; contentType: string; byteSize: number; sha256: string; note?: string },
): Promise<{ id: string }> {
  const dispute = await lockDispute(tx, disputeId);
  if (!['open', 'under_review'].includes(dispute.status)) {
    throw new ConflictError('dispute_not_accepting_evidence', `the dispute is ${dispute.status}`);
  }
  if (!EVIDENCE_TYPES.has(artifact.contentType)) {
    throw new AppError({ code: 'unsupported_content_type', httpStatus: 422, message: 'unsupported evidence type' });
  }
  if (artifact.byteSize > 10_485_760) {
    throw new AppError({ code: 'evidence_too_large', httpStatus: 413, message: 'evidence is capped at 10 MiB' });
  }
  const id = newId('evd');
  await tx.query(
    `INSERT INTO dispute_evidence
       (id, dispute_id, submitted_by_kind, submitted_by_id, s3_key, content_type, byte_size, sha256, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      id, disputeId, actor.kind === 'agent' ? 'agent' : 'user', actorId(actor),
      artifact.s3Key, artifact.contentType, artifact.byteSize, artifact.sha256, artifact.note ?? null,
    ],
  );
  return { id };
}

export async function submitRepresentment(tx: Tx, p: Principal, disputeId: string): Promise<Dispute> {
  const dispute = await lockDispute(tx, disputeId);
  if (dispute.source !== 'network') {
    throw new ConflictError('not_a_network_dispute', 'representment applies to network disputes');
  }
  if (dispute.respond_by_at !== null && dispute.respond_by_at.getTime() <= Date.now()) {
    throw new ConflictError('response_window_expired', 'the representment window has closed');
  }
  const { rows: evidence } = await tx.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM dispute_evidence WHERE dispute_id = $1`,
    [disputeId],
  );
  if (Number(evidence[0]?.n ?? 0) === 0) {
    throw new ConflictError('no_evidence_attached', 'attach evidence before representing');
  }
  const updated = await transitionDispute(tx, { kind: 'agent', principal: p }, disputeId, 'evidence_submitted', {
    reasonCode: 'representment_submitted',
  });
  await tx.query(
    `UPDATE dispute_evidence SET submitted_to_network_at = now() WHERE dispute_id = $1 AND submitted_to_network_at IS NULL`,
    [disputeId],
  );
  await enqueueEvent(tx, {
    type: 'chargeback.representment_submitted',
    aggregateId: disputeId,
    payload: {
      disputeId,
      networkCaseId: dispute.network_case_id,
      evidenceCount: Number(evidence[0]?.n),
      submittedAt: new Date().toISOString(),
    },
  });
  return updated;
}

/**
 * §6.6's timers, plus split 16 §6.2's three cardholder rules. Idempotent: every transition
 * re-asserts its precondition under the dispute lock, and every notice is guarded by its
 * marker column (16 §3.3), so a re-run on the same tick or a later one does nothing.
 */
export async function sweepDisputeDeadlines(
  now: Date = new Date(),
): Promise<{ expired: number; warned: number; windowMissed: number }> {
  let expired = 0;
  // Network disputes expire to lost at the deadline. A cardholder dispute expires only once
  // filed: the merchant's representment window passed with nothing from the network.
  const { rows: due } = await query<{ id: string }>(
    `SELECT id FROM disputes
      WHERE ((source = 'network' AND status IN ('open', 'under_review', 'evidence_submitted'))
          OR (source = 'cardholder' AND status = 'evidence_submitted'))
        AND respond_by_at <= $1
      LIMIT 50`,
    [now],
  );
  for (const { id } of due) {
    await withTransaction(
      async (tx) => {
        const dispute = await lockDispute(tx, id);
        if (dispute.respond_by_at === null || dispute.respond_by_at.getTime() > now.getTime()) return;
        if (dispute.source === 'cardholder') {
          if (dispute.status !== 'evidence_submitted') return;
          await transitionDispute(tx, { kind: 'system', serviceId: 'support:deadline' }, id, 'lost', {
            reasonCode: 'representment_window_passed',
            resolution: await chargebackResolution(tx, dispute),
          });
          expired += 1;
          return;
        }
        if (!['open', 'under_review', 'evidence_submitted'].includes(dispute.status)) return;
        await recordTransition(
          tx,
          dispute,
          'lost',
          { kind: 'system', serviceId: 'support:deadline' },
          'response_window_expired',
        );
        await tx.query(
          `UPDATE disputes SET status = 'lost', resolution = 'response_window_expired',
                  resolved_at = now(), updated_at = now() WHERE id = $1`,
          [id],
        );
        await closeIfSettled(tx, id);
        expired += 1;
      },
      { isolation: 'serializable' },
    );
  }

  // 16 §6.2: a cardholder filing window that passed unfiled. A notice, never a transition: the
  // missed window is the platform's failure, so an agent must still resolve the dispute. A
  // request the processor is still answering (approved) is not missed yet.
  let windowMissed = 0;
  await withTransaction(async (tx) => {
    const { rows } = await tx.query<{ id: string; claimant_user_id: string; subject_ref_id: string }>(
      `UPDATE disputes d SET window_missed_at = now(), updated_at = now()
        WHERE d.source = 'cardholder' AND d.status IN ('open', 'under_review')
          AND d.respond_by_at <= $1 AND d.window_missed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM card_chargebacks cb WHERE cb.dispute_id = d.id AND cb.status = 'approved')
        RETURNING d.id, d.claimant_user_id, d.subject_ref_id`,
      [now],
    );
    for (const d of rows) {
      const { rows: capture } = await tx.query<{ id: string }>(
        `SELECT id FROM card_transactions WHERE ref_id = $1`,
        [d.subject_ref_id],
      );
      await enqueueEvent(tx, {
        type: 'card.issuer_chargeback.window_missed',
        aggregateId: d.id,
        payload: { disputeId: d.id, userId: d.claimant_user_id, captureTxnId: capture[0]?.id ?? null },
      });
    }
    windowMissed = rows.length;
  });

  // Warnings: 72 h ahead for a network dispute (10), 7 days ahead of the filing deadline for a
  // cardholder one (16). Once each, by marker: 10's warning re-fired on every tick (review Q3).
  let warned = 0;
  await withTransaction(async (tx) => {
    const { rows } = await tx.query<{ id: string; respond_by_at: Date }>(
      `UPDATE disputes SET deadline_warned_at = now(), updated_at = now()
        WHERE status IN ('open', 'under_review') AND deadline_warned_at IS NULL
          AND respond_by_at > $1
          AND ((source = 'network' AND respond_by_at <= $1 + interval '72 hours')
            OR (source = 'cardholder' AND respond_by_at <= $1 + interval '7 days'))
        RETURNING id, respond_by_at`,
      [now],
    );
    for (const dispute of rows) {
      await enqueueEvent(tx, {
        type: 'dispute.deadline_approaching',
        aggregateId: dispute.id,
        payload: {
          disputeId: dispute.id,
          respondByAt: dispute.respond_by_at.toISOString(),
          hoursRemaining: Math.round((dispute.respond_by_at.getTime() - now.getTime()) / 3_600_000),
        },
      });
    }
    warned = rows.length;
  });
  return { expired, warned, windowMissed };
}

/** 16 §6.2: the chargeback stands. Full when it claimed the whole capture, else partial. */
async function chargebackResolution(tx: Tx, dispute: DisputeRow): Promise<DisputeResolution> {
  const { rows } = await tx.query<{ amount_cents: string }>(
    `SELECT amount_cents::text AS amount_cents FROM card_chargebacks
      WHERE dispute_id = $1 AND status = 'filed'`,
    [dispute.id],
  );
  const claimed = Number(rows[0]?.amount_cents ?? 0);
  return claimed >= Number(dispute.amount_cents) ? 'reversed_full' : 'reversed_partial';
}
