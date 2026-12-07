/**
 * Split 16 §6.3 — issuer chargebacks: an agent's request, four-eyes at 10's threshold, the
 * processor filing, and the tick that lapses pending requests and re-drives approved ones.
 *
 * Lock order (plan D9, review P5), with no exceptions:
 * - approve, reject and the expiry sweep lock the chargeback row only;
 * - every other path reads `dispute_id` with a plain SELECT, then locks
 *   dispute → chargeback → card movement → accounts (the last through `postEntries`).
 * Card movement rows are locked FOR NO KEY UPDATE, never FOR UPDATE (14's V1).
 *
 * The processor is called outside any transaction. Once it accepts, the network holds the
 * chargeback whether or not tx2 commits, so `approved` is durable and only the re-drive moves
 * it on. For the same reason nothing re-checks the cap after approval (spec S1a).
 */
import type { Principal } from '@app/auth';
import { getConfig } from '@app/config';
import { AppError, ConflictError, correlationId, log, newId, ValidationError } from '@app/core';
import { query, type Tx, withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { containsLuhnValidPan, findPanPath } from '@app/rails';
import {
  evidenceForFiling,
  lockDispute,
  markEvidenceSubmitted,
  transitionDispute,
  writeAudit,
} from '@app/support-ops';
import { postNetworkCredit } from './movements.ts';
import { asObligation } from './network.ts';
import {
  CardProcessorUnavailableError,
  CHARGEBACK_REASONS,
  type CardChargeback,
  type CardIssuingProcessor,
  type ChargebackReason,
  type ChargebackStatus,
  type FileChargebackAnswer,
  SystemReadOnlyForCardsError,
} from './types.ts';

export interface ChargebackDeps {
  processor: CardIssuingProcessor;
}

/** A pending request lapses after 10's reversal TTL (plan D8). */
const APPROVAL_TTL_MS = 24 * 3_600_000;
/** The re-drive leaves a fresh approval to its own caller for this long (plan D9). */
const REDRIVE_AFTER = '1 minute';
const LIVE = `('pending_approval', 'approved', 'filed', 'represented')`;
const DECLINE_CODE = /^[a-z][a-z0-9_]{0,63}$/;

interface ChargebackRow {
  id: string;
  dispute_id: string;
  capture_txn_id: string;
  card_id: string;
  user_id: string;
  amount_cents: string;
  reason: ChargebackReason;
  status: ChargebackStatus;
  requires_approval: boolean;
  requested_by_agent_id: string;
  approved_by_agent_id: string | null;
  approved_at: Date | null;
  rejected_reason: string | null;
  decline_reason: string | null;
  expires_at: Date;
  network_case_id: string | null;
  filed_at: Date | null;
  respond_by_at: Date | null;
  chargeback_card_txn_id: string | null;
  representment_card_txn_id: string | null;
  created_at: Date;
  updated_at: Date;
}

function mapChargeback(r: ChargebackRow): CardChargeback {
  return {
    id: r.id,
    disputeId: r.dispute_id,
    captureTxnId: r.capture_txn_id,
    cardId: r.card_id,
    userId: r.user_id,
    amountCents: Number(r.amount_cents),
    reason: r.reason,
    status: r.status,
    requiresApproval: r.requires_approval,
    requestedByAgentId: r.requested_by_agent_id,
    approvedByAgentId: r.approved_by_agent_id,
    approvedAt: r.approved_at,
    rejectedReason: r.rejected_reason,
    declineReason: r.decline_reason,
    expiresAt: r.expires_at,
    networkCaseId: r.network_case_id,
    filedAt: r.filed_at,
    respondByAt: r.respond_by_at,
    chargebackCardTxnId: r.chargeback_card_txn_id,
    representmentCardTxnId: r.representment_card_txn_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** The HTTP view: ids, statuses, cents and dates only. */
export function chargebackView(c: CardChargeback): Record<string, unknown> {
  return {
    id: c.id,
    disputeId: c.disputeId,
    captureTxnId: c.captureTxnId,
    cardId: c.cardId,
    userId: c.userId,
    amountCents: c.amountCents,
    reason: c.reason,
    status: c.status,
    requiresApproval: c.requiresApproval,
    requestedByAgentId: c.requestedByAgentId,
    approvedByAgentId: c.approvedByAgentId,
    approvedAt: c.approvedAt?.toISOString() ?? null,
    rejectedReason: c.rejectedReason,
    declineReason: c.declineReason,
    expiresAt: c.expiresAt.toISOString(),
    networkCaseId: c.networkCaseId,
    filedAt: c.filedAt?.toISOString() ?? null,
    respondByAt: c.respondByAt?.toISOString() ?? null,
    chargebackCardTxnId: c.chargebackCardTxnId,
    representmentCardTxnId: c.representmentCardTxnId,
    createdAt: c.createdAt.toISOString(),
  };
}

// ── §6.3 the cap ──────────────────────────────────────────────────────────────────────────

interface CaptureRow {
  id: string;
  kind: string;
  card_id: string;
  user_id: string;
  wallet_account_id: string;
  authorization_id: string | null;
  network_txn_id: string;
  amount_cents: string;
  suspense_cents: string;
  merchant_name: string;
  merchant_mcc: string;
}

const CAPTURE_COLUMNS = `ct.id, ct.kind, ct.card_id, ct.user_id, c.wallet_account_id, ct.authorization_id,
  ct.network_txn_id, ct.amount_cents::text AS amount_cents, ct.suspense_cents::text AS suspense_cents,
  ct.merchant_name, ct.merchant_mcc`;

interface Cap {
  refundedCents: number;
  chargeableCents: number;
}

/**
 * chargeable = max(0, min(C, captured(X) − refunded(X) − chargedBack(X))), with X the
 * capture's authorization. Plain reads: race-safe because every caller is SERIALIZABLE, and
 * so is 14's refund handler, which reads the live chargebacks on its authorization. A request
 * and a refund that each miss the other form a read-write cycle; Postgres aborts one, and its
 * retry sees the other.
 */
async function capFor(tx: Tx, capture: CaptureRow): Promise<Cap> {
  const amount = Number(capture.amount_cents);
  // A movement with no authorization has nothing to net.
  if (capture.authorization_id === null) return { refundedCents: 0, chargeableCents: amount };
  const { rows } = await tx.query<{ captured: string; refunded: string; charged_back: string }>(
    `SELECT
       COALESCE((SELECT sum(amount_cents) FROM card_transactions
                  WHERE authorization_id = $1 AND kind IN ('capture', 'force_capture')), 0)::text AS captured,
       COALESCE((SELECT sum(amount_cents) FROM card_transactions
                  WHERE authorization_id = $1 AND kind = 'refund'), 0)::text AS refunded,
       COALESCE((SELECT sum(cb.amount_cents) FROM card_chargebacks cb
                   JOIN card_transactions c ON c.id = cb.capture_txn_id
                  WHERE c.authorization_id = $1 AND c.id <> $2 AND cb.status IN ${LIVE}), 0)::text AS charged_back`,
    [capture.authorization_id, capture.id],
  );
  const r = rows[0];
  const refunded = Number(r?.refunded ?? 0);
  const open = Number(r?.captured ?? 0) - refunded - Number(r?.charged_back ?? 0);
  return { refundedCents: refunded, chargeableCents: Math.max(0, Math.min(amount, open)) };
}

function exceedsCapture(cap: Cap): ConflictError {
  return new ConflictError('chargeback_exceeds_capture', 'the chargeback exceeds what the cardholder still has at stake', {
    refundedCents: cap.refundedCents,
    chargeableCents: cap.chargeableCents,
  });
}

// ── degraded mode (plan D17) ──────────────────────────────────────────────────────────────

/** `/support` is never blocked at the edge, so the refusal is code. 0021's guard backs it. */
async function refuseIfDegraded(): Promise<void> {
  const { rows } = await query<{ mode: string }>(`SELECT mode FROM ops_degradation_mode WHERE id = 1`);
  const mode = rows[0]?.mode;
  if (mode !== undefined && mode !== 'full') throw new SystemReadOnlyForCardsError();
}

/** 55006 (0021's guard) and the explicit check answer the same 503. */
const guarded = asObligation;

// ── request ───────────────────────────────────────────────────────────────────────────────

/**
 * An agent asks to charge back a cardholder dispute. Below the four-eyes threshold it is
 * approved and filed in the same call; at or above it, it waits for a second agent.
 */
export async function requestChargeback(
  p: Principal,
  disputeId: string,
  input: { amountCents?: number; reason: string },
  deps: ChargebackDeps,
): Promise<CardChargeback> {
  if (!(CHARGEBACK_REASONS as readonly string[]).includes(input.reason)) {
    throw new ValidationError(`reason must be one of ${CHARGEBACK_REASONS.join(', ')}`);
  }
  if (input.amountCents !== undefined && (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0)) {
    throw new ValidationError('amountCents must be a positive integer');
  }
  await refuseIfDegraded();
  const created = await guarded(() =>
    withTransaction(
      async (tx) => {
        const dispute = await lockDispute(tx, disputeId);
        if (dispute.source !== 'cardholder') {
          throw new ConflictError('not_a_card_dispute', 'only a cardholder dispute can be charged back');
        }
        if (dispute.status === 'open') {
          await transitionDispute(tx, { kind: 'agent', principal: p }, disputeId, 'under_review', {
            reasonCode: 'chargeback_requested',
          });
        } else if (dispute.status !== 'under_review') {
          // A racing request that already filed moved the dispute on. Name the chargeback, not
          // the state it left behind, so both racers' losers see one answer.
          const { rows: live } = await tx.query(
            `SELECT 1 FROM card_chargebacks WHERE dispute_id = $1 AND status IN ${LIVE}`,
            [disputeId],
          );
          if (live.length > 0) throw alreadyChargedBack();
          throw new ConflictError('dispute_not_under_review', `the dispute is ${dispute.status}`);
        }
        const { rows: captures } = await tx.query<CaptureRow>(
          `SELECT ${CAPTURE_COLUMNS}
             FROM card_transactions ct JOIN cards c ON c.id = ct.card_id
            WHERE ct.ref_id = $1
              FOR NO KEY UPDATE OF ct`,
          [dispute.subject_ref_id],
        );
        const capture = captures[0];
        if (capture === undefined || (capture.kind !== 'capture' && capture.kind !== 'force_capture')) {
          throw new ConflictError('not_a_card_dispute', 'the dispute does not name a card purchase');
        }
        const { rows: live } = await tx.query(
          `SELECT 1 FROM card_chargebacks WHERE (dispute_id = $1 OR capture_txn_id = $2) AND status IN ${LIVE}`,
          [disputeId, capture.id],
        );
        if (live.length > 0) throw alreadyChargedBack();

        const cap = await capFor(tx, capture);
        const amount = input.amountCents ?? cap.chargeableCents;
        if (amount <= 0 || amount > cap.chargeableCents) throw exceedsCapture(cap);
        if (dispute.respond_by_at === null || dispute.respond_by_at.getTime() <= Date.now()) {
          throw new ConflictError('chargeback_window_expired', 'the network no longer accepts a chargeback on this purchase');
        }

        const requiresApproval = amount >= getConfig().support.fourEyesThresholdCents;
        const status: ChargebackStatus = requiresApproval ? 'pending_approval' : 'approved';
        const { rows } = await tx.query<ChargebackRow>(
          `INSERT INTO card_chargebacks
             (id, dispute_id, capture_txn_id, card_id, user_id, amount_cents, reason, status,
              requires_approval, requested_by_agent_id, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() + make_interval(secs => $11))
           RETURNING *`,
          [
            newId('icb'), disputeId, capture.id, capture.card_id, capture.user_id, amount, input.reason, status,
            requiresApproval, p.userId, APPROVAL_TTL_MS / 1000,
          ],
        );
        const row = rows[0] as ChargebackRow;
        await writeAudit(tx, {
          correlationId: correlationId(),
          actorKind: 'agent',
          actorId: p.userId,
          actorScopes: p.scopes,
          action: 'card_chargeback.request',
          subjectKind: 'card_chargeback',
          subjectId: row.id,
          before: null,
          after: {
            status,
            disputeId,
            amountCents: amount,
            requiresApproval,
            refundedCents: cap.refundedCents,
            chargeableCents: cap.chargeableCents,
          },
          reasonCode: input.reason,
        });
        await enqueueEvent(tx, {
          type: 'card.issuer_chargeback.requested',
          aggregateId: row.id,
          payload: { chargebackId: row.id, disputeId, userId: capture.user_id, amountCents: amount, requiresApproval },
        });
        return mapChargeback(row);
      },
      { isolation: 'serializable' },
    ).catch((e: unknown) => {
      throw liveIndexConflict(e) ? alreadyChargedBack() : e;
    }),
  );
  return created.status === 'approved' ? fileChargeback(created.id, deps) : created;
}

function alreadyChargedBack(): ConflictError {
  return new ConflictError('already_charged_back', 'a live chargeback already exists for this dispute or purchase');
}

/** The live-row indexes, if a concurrent request slipped past the pre-check's snapshot. */
function liveIndexConflict(e: unknown): boolean {
  const cause = (e as { cause?: { code?: string; constraint?: string } } | undefined)?.cause;
  return cause?.code === '23505' && (cause.constraint ?? '').startsWith('icb_one_live_');
}

// ── approve / reject ─────────────────────────────────────────────────────────────────────

export async function approveChargeback(p: Principal, chargebackId: string, deps: ChargebackDeps): Promise<CardChargeback> {
  await refuseIfDegraded();
  await guarded(() =>
    withTransaction(
      async (tx) => {
        // The chargeback row only (plan D9): locking the dispute first would invert tx2's order.
        const { rows } = await tx.query<ChargebackRow>(`SELECT * FROM card_chargebacks WHERE id = $1 FOR UPDATE`, [
          chargebackId,
        ]);
        const row = rows[0];
        if (row === undefined) throw notFound();
        if (row.status !== 'pending_approval') throw new ConflictError('request_not_pending', 'the request is not pending');
        if (row.expires_at.getTime() <= Date.now()) {
          throw new ConflictError('request_expired', 'the approval window has closed');
        }
        if (row.requested_by_agent_id === p.userId) {
          throw new AppError({ code: 'self_approval_forbidden', httpStatus: 403, message: 'you cannot approve your own request' });
        }
        // A linked refund can land while a request waits for its second agent (§6.3).
        const { rows: captures } = await tx.query<CaptureRow>(
          `SELECT ${CAPTURE_COLUMNS} FROM card_transactions ct JOIN cards c ON c.id = ct.card_id WHERE ct.id = $1`,
          [row.capture_txn_id],
        );
        const cap = await capFor(tx, captures[0] as CaptureRow);
        if (Number(row.amount_cents) > cap.chargeableCents) throw exceedsCapture(cap);
        await tx.query(
          `UPDATE card_chargebacks
              SET status = 'approved', approved_by_agent_id = $2, approved_at = now(), updated_at = now()
            WHERE id = $1`,
          [chargebackId, p.userId],
        );
        await writeAudit(tx, {
          correlationId: correlationId(),
          actorKind: 'agent',
          actorId: p.userId,
          actorScopes: p.scopes,
          action: 'card_chargeback.approve',
          subjectKind: 'card_chargeback',
          subjectId: chargebackId,
          before: { status: 'pending_approval' },
          after: { status: 'approved', refundedCents: cap.refundedCents, chargeableCents: cap.chargeableCents },
        });
      },
      { isolation: 'serializable' },
    ),
  );
  return fileChargeback(chargebackId, deps);
}

export async function rejectChargeback(p: Principal, chargebackId: string, reason: string): Promise<CardChargeback> {
  if (typeof reason !== 'string' || reason.trim().length < 1 || reason.length > 500) {
    throw new ValidationError('reason must be 1–500 characters');
  }
  return guarded(() =>
    withTransaction(
      async (tx) => {
        const { rows } = await tx.query<ChargebackRow>(
          `UPDATE card_chargebacks SET status = 'rejected', rejected_reason = $2, updated_at = now()
            WHERE id = $1 AND status = 'pending_approval'
            RETURNING *`,
          [chargebackId, reason],
        );
        const row = rows[0];
        if (row === undefined) throw new ConflictError('request_not_pending', 'the request is not pending');
        await writeAudit(tx, {
          correlationId: correlationId(),
          actorKind: 'agent',
          actorId: p.userId,
          actorScopes: p.scopes,
          action: 'card_chargeback.reject',
          subjectKind: 'card_chargeback',
          subjectId: chargebackId,
          before: { status: 'pending_approval' },
          after: { status: 'rejected' },
          reasonText: reason,
        });
        return mapChargeback(row);
      },
      { isolation: 'serializable' },
    ),
  );
}

function notFound(): AppError {
  return new AppError({ code: 'not_found', httpStatus: 404, message: 'no such chargeback' });
}

// ── filing ────────────────────────────────────────────────────────────────────────────────

const SYSTEM = { kind: 'system', serviceId: 'cards:chargeback' } as const;

/**
 * Files an `approved` chargeback: the processor outside any transaction, then tx2. Safe to
 * call twice: the processor is idempotent on the chargeback id and tx2 re-checks the status.
 */
export async function fileChargeback(chargebackId: string, deps: ChargebackDeps): Promise<CardChargeback> {
  await refuseIfDegraded();
  const { rows } = await query<ChargebackRow & { disputed_network_txn_id: string }>(
    `SELECT cb.*, ct.network_txn_id AS disputed_network_txn_id
       FROM card_chargebacks cb JOIN card_transactions ct ON ct.id = cb.capture_txn_id
      WHERE cb.id = $1`,
    [chargebackId],
  );
  const row = rows[0];
  if (row === undefined) throw notFound();
  if (row.status !== 'approved') return mapChargeback(row);

  let answer: FileChargebackAnswer;
  try {
    answer = await deps.processor.fileChargeback({
      chargebackId,
      disputedNetworkTxnId: row.disputed_network_txn_id,
      amountCents: Number(row.amount_cents),
      reason: row.reason,
      evidence: await evidenceForFiling({ query }, row.dispute_id),
    });
  } catch (e) {
    log.warn({ err: e, chargebackId }, 'chargeback filing: processor unavailable; the tick re-drives it');
    throw new CardProcessorUnavailableError(e);
  }
  // This answer never passed the webhook's raw-body scan (plan D10). On a hit, store nothing:
  // the row stays approved, and every re-drive logs the defect again.
  const panPath = findPanPath(answer);
  if (panPath !== undefined) {
    log.error({ reasonCode: 'pan_shaped_content', path: panPath, chargebackId }, 'PAN-shaped processor answer refused');
    throw new CardProcessorUnavailableError();
  }
  if (!answer.accepted) return recordDecline(row, answer.declineReason);
  return guarded(() => postFiling(row, answer));
}

async function recordDecline(row: ChargebackRow, reported: string): Promise<never> {
  const declineReason = DECLINE_CODE.test(reported) && !containsLuhnValidPan(reported) ? reported : 'unspecified';
  await guarded(() =>
    withTransaction(
      async (tx) => {
        const { rows } = await tx.query<ChargebackRow>(
          `UPDATE card_chargebacks SET status = 'network_declined', decline_reason = $2, updated_at = now()
            WHERE id = $1 AND status = 'approved'
            RETURNING *`,
          [row.id, declineReason],
        );
        if (rows[0] === undefined) return; // another caller recorded the answer first
        await writeAudit(tx, {
          correlationId: correlationId(),
          actorKind: 'system',
          actorId: SYSTEM.serviceId,
          actorScopes: [],
          action: 'card_chargeback.declined',
          subjectKind: 'card_chargeback',
          subjectId: row.id,
          before: { status: 'approved' },
          after: { status: 'network_declined', declineReason },
        });
        await enqueueEvent(tx, {
          type: 'card.issuer_chargeback.declined',
          aggregateId: row.id,
          payload: { chargebackId: row.id, disputeId: row.dispute_id, userId: row.user_id, declineReason },
        });
      },
      { isolation: 'serializable' },
    ),
  );
  throw new AppError({
    code: 'chargeback_declined',
    httpStatus: 422,
    message: 'the network declined the chargeback',
    details: { declineReason },
  });
}

/** tx2 (§6.3): post the credit, mark the chargeback filed, move the dispute on. */
function postFiling(
  row: ChargebackRow,
  answer: Extract<FileChargebackAnswer, { accepted: true }>,
): Promise<CardChargeback> {
  const respondByAt =
    answer.respondByAt !== null && !Number.isNaN(Date.parse(answer.respondByAt)) ? new Date(answer.respondByAt) : null;
  return withTransaction(
    async (tx) => {
      await lockDispute(tx, row.dispute_id);
      const { rows: locked } = await tx.query<ChargebackRow>(`SELECT * FROM card_chargebacks WHERE id = $1 FOR UPDATE`, [
        row.id,
      ]);
      const cb = locked[0] as ChargebackRow;
      if (cb.status !== 'approved') return mapChargeback(cb); // a re-drive got there first
      const { rows: captures } = await tx.query<CaptureRow>(
        `SELECT ${CAPTURE_COLUMNS}
           FROM card_transactions ct JOIN cards c ON c.id = ct.card_id
          WHERE ct.id = $1
            FOR NO KEY UPDATE OF ct`,
        [cb.capture_txn_id],
      );
      const capture = captures[0] as CaptureRow;
      const amount = Number(cb.amount_cents);
      const posted = await postNetworkCredit(
        tx,
        { id: capture.card_id, user_id: capture.user_id, wallet_account_id: capture.wallet_account_id },
        'chargeback',
        {
          networkTxnId: answer.networkTxnId,
          amountCents: amount,
          merchantName: capture.merchant_name,
          merchantMcc: capture.merchant_mcc,
          authorizationId: null,
        },
        Number(capture.suspense_cents),
      );
      const { rows: filed } = await tx.query<ChargebackRow>(
        `UPDATE card_chargebacks
            SET status = 'filed', network_case_id = $2, filed_at = now(),
                respond_by_at = COALESCE($3::timestamptz, now() + make_interval(days => $4)),
                chargeback_card_txn_id = $5, updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [cb.id, answer.networkCaseId, respondByAt, getConfig().cardIssuing.representmentWindowDays, posted.id],
      );
      const done = filed[0] as ChargebackRow;
      await transitionDispute(tx, SYSTEM, cb.dispute_id, 'evidence_submitted', { reasonCode: 'chargeback_filed' });
      // The dispute's respond_by_at always holds the network's next date (§3.3).
      await tx.query(
        `UPDATE disputes SET network_case_id = $2, respond_by_at = $3, updated_at = now() WHERE id = $1`,
        [cb.dispute_id, answer.networkCaseId, done.respond_by_at],
      );
      await markEvidenceSubmitted(tx, cb.dispute_id);
      await writeAudit(tx, {
        correlationId: correlationId(),
        actorKind: 'system',
        actorId: SYSTEM.serviceId,
        actorScopes: [],
        action: 'card_chargeback.file',
        subjectKind: 'card_chargeback',
        subjectId: cb.id,
        before: { status: 'approved' },
        after: { status: 'filed', networkCaseId: answer.networkCaseId, chargebackCardTxnId: posted.id },
      });
      await enqueueEvent(tx, {
        type: 'card.issuer_chargeback.filed',
        aggregateId: cb.id,
        payload: {
          chargebackId: cb.id,
          disputeId: cb.dispute_id,
          txnId: posted.txnId,
          refId: posted.refId,
          userId: cb.user_id,
          cardId: cb.card_id,
          amountCents: amount,
          walletCents: posted.walletCents,
          suspenseCents: posted.suspenseCents,
          networkCaseId: answer.networkCaseId,
        },
      });
      if (posted.unappliedCents > 0) {
        // A closed wallet takes nothing: the cardholder's share waits in suspense (§6.4).
        await enqueueEvent(tx, {
          type: 'card.issuer_chargeback.unapplied',
          aggregateId: cb.id,
          payload: {
            chargebackId: cb.id,
            txnId: posted.txnId,
            refId: posted.refId,
            userId: cb.user_id,
            amountCents: posted.unappliedCents,
          },
        });
      }
      return mapChargeback(done);
    },
    { isolation: 'serializable' },
  );
}

// ── the tick ──────────────────────────────────────────────────────────────────────────────

/**
 * Lapses pending requests past `expires_at`, and re-drives `approved` rows the processor has
 * not answered. Only `pending_approval` expires: an approved row may already be held by the
 * network. Idempotent.
 */
export async function sweepChargebacks(
  now: Date,
  deps: ChargebackDeps,
): Promise<{ expired: number; redriven: number }> {
  const { rowCount } = await query(
    `UPDATE card_chargebacks SET status = 'expired', updated_at = now()
      WHERE status = 'pending_approval' AND expires_at <= $1`,
    [now],
  );
  const { rows: due } = await query<{ id: string }>(
    `SELECT id FROM card_chargebacks
      WHERE status = 'approved' AND updated_at <= $1::timestamptz - interval '${REDRIVE_AFTER}'
      ORDER BY updated_at LIMIT 50`,
    [now],
  );
  let redriven = 0;
  for (const { id } of due) {
    try {
      await fileChargeback(id, deps);
      redriven += 1;
    } catch (e) {
      if (e instanceof AppError && e.code === 'chargeback_declined') {
        redriven += 1; // answered: the network said no
        continue;
      }
      log.warn({ err: e, chargebackId: id }, 'chargeback re-drive did not file; the next tick retries');
    }
  }
  return { expired: rowCount ?? 0, redriven };
}

// ── reads ─────────────────────────────────────────────────────────────────────────────────

export async function getChargeback(chargebackId: string): Promise<{
  chargeback: CardChargeback;
  dispute: { id: string; status: string; resolution: string | null; respondByAt: string | null };
  movements: Record<string, unknown>[];
}> {
  const { rows } = await query<ChargebackRow>(`SELECT * FROM card_chargebacks WHERE id = $1`, [chargebackId]);
  const row = rows[0];
  if (row === undefined) throw notFound();
  const { rows: disputes } = await query<{ id: string; status: string; resolution: string | null; respond_by_at: Date | null }>(
    `SELECT id, status::text AS status, resolution::text AS resolution, respond_by_at FROM disputes WHERE id = $1`,
    [row.dispute_id],
  );
  const d = disputes[0];
  const { rows: movements } = await query<{
    id: string; kind: string; amount_cents: string; wallet_cents: string; suspense_cents: string;
    txn_id: string; ref_id: string; created_at: Date;
  }>(
    `SELECT id, kind, amount_cents::text AS amount_cents, wallet_cents::text AS wallet_cents,
            suspense_cents::text AS suspense_cents, txn_id, ref_id, created_at
       FROM card_transactions WHERE id IN ($1, $2, $3)
      ORDER BY created_at, id`,
    [row.capture_txn_id, row.chargeback_card_txn_id ?? '', row.representment_card_txn_id ?? ''],
  );
  return {
    chargeback: mapChargeback(row),
    dispute: {
      id: row.dispute_id,
      status: d?.status ?? 'unknown',
      resolution: d?.resolution ?? null,
      respondByAt: d?.respond_by_at?.toISOString() ?? null,
    },
    movements: movements.map((m) => ({
      cardTransactionId: m.id,
      kind: m.kind,
      amountCents: Number(m.amount_cents),
      walletCents: Number(m.wallet_cents),
      suspenseCents: Number(m.suspense_cents),
      txnId: m.txn_id,
      refId: m.ref_id,
      createdAt: m.created_at.toISOString(),
    })),
  };
}

const PAGE = 50;

export async function listChargebacks(filter: { status?: string; cursor?: string }): Promise<{
  chargebacks: CardChargeback[];
  nextCursor: string | null;
}> {
  const cursor = filter.cursor ?? null;
  if (cursor !== null && Number.isNaN(Date.parse(cursor))) throw new ValidationError('cursor is malformed');
  const { rows } = await query<ChargebackRow>(
    `SELECT * FROM card_chargebacks
      WHERE ($1::text IS NULL OR status = $1)
        AND ($2::timestamptz IS NULL OR created_at < $2)
      ORDER BY created_at DESC, id DESC
      LIMIT ${PAGE + 1}`,
    [filter.status ?? null, cursor],
  );
  const page = rows.slice(0, PAGE);
  return {
    chargebacks: page.map(mapChargeback),
    nextCursor: rows.length > PAGE ? (page[page.length - 1]?.created_at.toISOString() ?? null) : null,
  };
}
