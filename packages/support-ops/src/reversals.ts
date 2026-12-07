/**
 * Split 10 §4.1/§6.8 — request → approve → execute. `executeReversal` is the ONLY function
 * in the codebase that posts a reversing group; it reads the request FOR UPDATE, re-plans
 * against CURRENT balances (an approval granted at 10:00 must not replay a 10:00 plan at
 * 16:00), posts through 02's postEntries, and marks the request executed. Four independent
 * gates, three of them in the database.
 */
import type { Principal } from '@app/auth';
import { AppError, ConflictError, correlationId, newId, type Money } from '@app/core';
import { getConfig } from '@app/config';
import { query, type Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { postEntries } from '@app/ledger';
import { writeAudit } from './audit.ts';
import {
  planLegs,
  planWriteOff,
  requiresFourEyes,
  SUSPENSE_ACCOUNT,
  type OriginalLeg,
  type PlannedReversal,
  type ReversalShape,
} from './plan.ts';

const APPROVAL_TTL_HOURS = 24;

export interface ReversalRequest {
  id: string;
  shape: ReversalShape;
  status: 'pending_approval' | 'approved' | 'executed' | 'rejected' | 'expired';
  originalRefId: string | null;
  suspensePositionId: string | null;
  disputeId: string | null;
  amountCents: number;
  requiresApproval: boolean;
  requestedByAgentId: string;
  approvedByAgentId: string | null;
  executedRefId: string | null;
  plan: PlannedReversal | null;
}

interface RequestRow {
  id: string; shape: ReversalShape; status: ReversalRequest['status'];
  original_ref_id: string | null; suspense_position_id: string | null;
  dispute_id: string | null; amount_cents: string; requires_approval: boolean;
  requested_by_agent_id: string; approved_by_agent_id: string | null;
  executed_ref_id: string | null; reason_code: string;
}

const mapRequest = (r: RequestRow, plan: PlannedReversal | null = null): ReversalRequest => ({
  id: r.id,
  shape: r.shape,
  status: r.status,
  originalRefId: r.original_ref_id,
  suspensePositionId: r.suspense_position_id,
  disputeId: r.dispute_id,
  amountCents: Number(r.amount_cents),
  requiresApproval: r.requires_approval,
  requestedByAgentId: r.requested_by_agent_id,
  approvedByAgentId: r.approved_by_agent_id,
  executedRefId: r.executed_ref_id,
  plan,
});

/**
 * The original group's per-account NET across its ref family (a top-up's pending+settle
 * legs net to one credit), excluding released mirrors — the enrichment lesson from 09.
 */
export async function loadGroupLegs(tx: Tx, refId: string): Promise<OriginalLeg[]> {
  const { rows } = await tx.query<{
    account_id: string; kind: string; net_cents: string;
  }>(
    `SELECT e.account_id, a.kind,
            sum(CASE WHEN e.direction = 'credit' THEN e.amount_cents ELSE -e.amount_cents END)::text AS net_cents
       FROM ledger_entries e JOIN accounts a ON a.id = e.account_id
      WHERE e.ref_id IN ($1, $1 || '_settle', $1 || '_release') AND e.state <> 'released'
      GROUP BY e.account_id, a.kind
     HAVING sum(CASE WHEN e.direction = 'credit' THEN e.amount_cents ELSE -e.amount_cents END) <> 0`,
    [refId],
  );
  return rows.map((r) => {
    const net = Number(r.net_cents);
    return {
      accountId: r.account_id,
      accountKind: r.kind,
      direction: net > 0 ? ('credit' as const) : ('debit' as const),
      amountCents: Math.abs(net),
    };
  });
}

/**
 * 16-card-chargebacks/spec.md §6.7: a card movement is never reversed here. A reversal would move
 * `card_settlement` with no network movement behind it, so the network still collects: the
 * platform pays twice. The only remedy is an issuer chargeback through the network (split 16).
 */
async function assertNotCardMovement(tx: Tx, refId: string): Promise<void> {
  const { rows } = await tx.query(`SELECT 1 FROM card_transactions WHERE ref_id = $1`, [refId]);
  if (rows.length > 0) {
    throw new ConflictError(
      'original_not_reversible',
      'a card movement is charged back through the network, not reversed',
      { use: 'card_chargeback' },
    );
  }
}

/** Locked availability for the constrained accounts the plan will debit. */
async function lockedAvailability(
  tx: Tx,
  legs: readonly OriginalLeg[],
): Promise<Map<string, number>> {
  const targets = legs
    .filter((l) => l.direction === 'credit' && (l.accountKind === 'user_wallet' || l.accountKind === 'merchant_payout'))
    .map((l) => l.accountId)
    .sort(); // 02's rule: sorted lock order, always
  const out = new Map<string, number>();
  for (const accountId of targets) {
    const { rows } = await tx.query<{ balance_cents: string; pending_cents: string }>(
      `SELECT balance_cents::text AS balance_cents, pending_cents::text AS pending_cents
         FROM accounts WHERE id = $1 FOR UPDATE`,
      [accountId],
    );
    const balance = BigInt(rows[0]?.balance_cents ?? '0');
    const pending = BigInt(rows[0]?.pending_cents ?? '0');
    out.set(accountId, Number(balance + (pending < 0n ? pending : 0n)));
  }
  return out;
}

/** §6.3's cumulative cap, serialised by FOR UPDATE on the transactions header. */
async function assertWithinOriginal(
  tx: Tx,
  originalRefId: string,
  amountCents: number,
  excludeRequestId: string,
): Promise<{ originalCents: number; priorCents: number; subjectTxnId: string }> {
  const { rows: headers } = await tx.query<{ id: string; amount_cents: string }>(
    `SELECT id, amount_cents::text AS amount_cents FROM transactions WHERE ref_id = $1 FOR UPDATE`,
    [originalRefId],
  );
  const header = headers[0];
  if (header === undefined) {
    throw new AppError({ code: 'ref_not_found', httpStatus: 404, message: 'no transaction for that ref' });
  }
  const { rows: prior } = await tx.query<{ sum: string }>(
    `SELECT COALESCE(SUM(amount_cents), 0)::text AS sum FROM reversal_requests
      WHERE original_ref_id = $1 AND status = 'executed' AND id <> $2`,
    [originalRefId, excludeRequestId],
  );
  const originalCents = Number(header.amount_cents);
  const priorCents = Number(prior[0]?.sum ?? 0);
  if (priorCents >= originalCents) {
    throw new ConflictError('already_fully_reversed', 'nothing left to reverse');
  }
  if (priorCents + amountCents > originalCents) {
    throw new ConflictError('reversal_exceeds_original', 'cumulative reversals would exceed the original');
  }
  return { originalCents, priorCents, subjectTxnId: header.id };
}

export interface RequestInput {
  shape: ReversalShape;
  originalRefId?: string;
  suspensePositionId?: string;
  amountCents?: Money;
  disputeId?: string;
  reasonCode: string;
  reasonText?: string;
}

/** §6.8 step 1 (or the inline-execute path when no approval is required). */
export async function requestReversal(
  tx: Tx,
  principal: Principal,
  input: RequestInput,
): Promise<ReversalRequest> {
  const threshold = getConfig().support.fourEyesThresholdCents;

  let amountCents: number;
  let opensSuspense = false;
  let plan: PlannedReversal | null = null;

  if (input.shape === 'suspense_write_off') {
    if (input.suspensePositionId === undefined) {
      throw new AppError({ code: 'validation_failed', httpStatus: 422, message: 'suspensePositionId is required' });
    }
    const { rows } = await tx.query<{ amount_cents: string; status: string }>(
      `SELECT amount_cents::text AS amount_cents, status FROM suspense_positions WHERE id = $1 FOR UPDATE`,
      [input.suspensePositionId],
    );
    const position = rows[0];
    if (position === undefined) {
      throw new AppError({ code: 'not_found', httpStatus: 404, message: 'no such suspense position' });
    }
    if (position.status !== 'open') {
      throw new ConflictError('original_not_reversible', 'the position is already written off');
    }
    amountCents = Number(position.amount_cents);
    plan = planWriteOff(amountCents);
  } else {
    if (input.originalRefId === undefined) {
      throw new AppError({ code: 'validation_failed', httpStatus: 422, message: 'originalRefId is required' });
    }
    if (input.shape === 'partial_reversal' && input.amountCents === undefined) {
      throw new AppError({ code: 'amount_required_for_partial', httpStatus: 422, message: 'partial reversals need amountCents' });
    }
    await assertNotCardMovement(tx, input.originalRefId);
    const legs = await loadGroupLegs(tx, input.originalRefId);
    if (legs.length === 0) {
      throw new AppError({ code: 'ref_not_found', httpStatus: 404, message: 'no ledger group for that ref' });
    }
    let originalCents: number;
    if (input.shape === 'representment_restore') {
      // The target is a REVERSING GROUP — headerless by design. Its total is the group's
      // one-sided sum; the cumulative cap does not apply (a restore happens at most once,
      // guarded by the executed-ref uniqueness on its request row).
      originalCents = legs
        .filter((l) => l.direction === 'debit')
        .reduce((a, l) => a + l.amountCents, 0);
    } else {
      const cap = await assertWithinOriginal(tx, input.originalRefId, input.amountCents ?? 0, 'pre-check');
      originalCents = cap.originalCents;
    }
    amountCents = input.amountCents ?? originalCents;
    const claimant = legs.find((l) => l.direction === 'debit'); // the payer/funding side
    const availability = await lockedAvailability(tx, legs);
    plan = planLegs({
      shape: input.shape,
      originalLegs: legs,
      claimantAccountId: claimant?.accountId ?? '',
      amountCents,
      totalCents: originalCents,
      availableByAccount: availability,
    });
    opensSuspense = plan.shortfall !== null;
  }

  const needsApproval = requiresFourEyes({
    shape: input.shape,
    amountCents,
    opensSuspensePosition: opensSuspense,
    thresholdCents: threshold,
  });

  const { rows } = await tx.query<RequestRow>(
    `INSERT INTO reversal_requests
       (id, shape, original_ref_id, suspense_position_id, dispute_id, amount_cents,
        requires_approval, requested_by_agent_id, requested_by_scopes, expires_at,
        reason_code, reason_text)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(hours => $10), $11, $12)
     RETURNING *`,
    [
      newId('rvr'), input.shape, input.originalRefId ?? null, input.suspensePositionId ?? null,
      input.disputeId ?? null, amountCents, needsApproval, principal.userId,
      principal.scopes, APPROVAL_TTL_HOURS, input.reasonCode, input.reasonText ?? null,
    ],
  );
  const request = rows[0] as RequestRow;

  await writeAudit(tx, {
    correlationId: correlationId(),
    actorKind: 'agent',
    actorId: principal.userId,
    actorScopes: principal.scopes,
    action: 'reversal.request',
    subjectKind: 'reversal_request',
    subjectId: request.id,
    before: null,
    after: { shape: input.shape, amountCents, requiresApproval: needsApproval, plan: plan?.legs },
    reasonCode: input.reasonCode,
  });

  if (!needsApproval) {
    const executed = await executeReversal(tx, request.id, { actorId: principal.userId });
    const { rows: fresh } = await tx.query<RequestRow>(
      `SELECT * FROM reversal_requests WHERE id = $1`,
      [request.id],
    );
    return mapRequest(fresh[0] as RequestRow, executed.plan);
  }
  return mapRequest(request, plan);
}

export async function approveReversal(
  tx: Tx,
  p: Principal,
  requestId: string,
): Promise<ReversalRequest> {
  const { rows } = await tx.query<RequestRow & { expires_at: Date }>(
    `SELECT * FROM reversal_requests WHERE id = $1 FOR UPDATE`,
    [requestId],
  );
  const request = rows[0];
  if (request === undefined) {
    throw new AppError({ code: 'not_found', httpStatus: 404, message: 'no such request' });
  }
  if (request.status !== 'pending_approval') {
    throw new ConflictError('request_not_pending', `the request is ${request.status}`);
  }
  if (request.expires_at.getTime() <= Date.now()) {
    throw new ConflictError('request_expired', 'the approval window has closed');
  }
  if (request.requested_by_agent_id === p.userId) {
    // The DB CHECK is the backstop; this is the friendly 403.
    throw new AppError({ code: 'self_approval_forbidden', httpStatus: 403, message: 'you cannot approve your own request' });
  }
  await tx.query(
    `UPDATE reversal_requests SET status = 'approved', approved_by_agent_id = $2, approved_at = now()
      WHERE id = $1`,
    [requestId, p.userId],
  );
  await writeAudit(tx, {
    correlationId: correlationId(),
    actorKind: 'agent',
    actorId: p.userId,
    actorScopes: p.scopes,
    action: 'reversal.approve',
    subjectKind: 'reversal_request',
    subjectId: requestId,
    before: { status: 'pending_approval' },
    after: { status: 'approved' },
  });
  const executed = await executeReversal(tx, requestId, { actorId: p.userId });
  const { rows: fresh } = await tx.query<RequestRow>(
    `SELECT * FROM reversal_requests WHERE id = $1`,
    [requestId],
  );
  return mapRequest(fresh[0] as RequestRow, executed.plan);
}

export async function rejectReversal(
  tx: Tx,
  p: Principal,
  requestId: string,
  reason: string,
): Promise<ReversalRequest> {
  const { rows } = await tx.query<RequestRow>(
    `UPDATE reversal_requests SET status = 'rejected', rejected_reason = $2
      WHERE id = $1 AND status = 'pending_approval'
      RETURNING *`,
    [requestId, reason],
  );
  if (rows[0] === undefined) {
    throw new ConflictError('request_not_pending', 'the request is not pending');
  }
  await writeAudit(tx, {
    correlationId: correlationId(),
    actorKind: 'agent',
    actorId: p.userId,
    actorScopes: p.scopes,
    action: 'reversal.reject',
    subjectKind: 'reversal_request',
    subjectId: requestId,
    before: { status: 'pending_approval' },
    after: { status: 'rejected' },
    reasonText: reason,
  });
  return mapRequest(rows[0]);
}

/**
 * THE single posting path. Re-plans against current balances; a balance that dropped
 * between request and approval routes the difference to suspense instead of failing.
 */
export async function executeReversal(
  tx: Tx,
  requestId: string,
  opts: { actorId: string; disputeId?: string },
): Promise<{ reversalRefId: string; suspensePositionId: string | null; plan: PlannedReversal }> {
  const { rows } = await tx.query<RequestRow & { expires_at: Date }>(
    `SELECT * FROM reversal_requests WHERE id = $1 FOR UPDATE`,
    [requestId],
  );
  const request = rows[0];
  if (request === undefined) {
    throw new AppError({ code: 'not_found', httpStatus: 404, message: 'no such request' });
  }
  const executable =
    request.status === 'approved' ||
    (request.status === 'pending_approval' && !request.requires_approval);
  if (!executable) {
    throw new ConflictError('request_not_pending', `the request is ${request.status}`);
  }
  // The posting path's own check, so a request created before the guard or written directly
  // (as ingestChargeback does) cannot reverse a card movement either.
  if (request.original_ref_id !== null) {
    await assertNotCardMovement(tx, request.original_ref_id);
  }

  let plan: PlannedReversal;
  let subjectTxnId: string | null = null;
  let originalCents = 0;
  let priorCents = 0;

  if (request.shape === 'suspense_write_off') {
    const { rows: positions } = await tx.query<{ amount_cents: string; status: string }>(
      `SELECT amount_cents::text AS amount_cents, status FROM suspense_positions WHERE id = $1 FOR UPDATE`,
      [request.suspense_position_id],
    );
    const position = positions[0];
    if (position === undefined || position.status !== 'open') {
      throw new ConflictError('original_not_reversible', 'the position is not open');
    }
    plan = planWriteOff(Number(position.amount_cents));
  } else if (request.shape === 'representment_restore') {
    const originalRefId = request.original_ref_id as string;
    const legs = await loadGroupLegs(tx, originalRefId);
    const availability = await lockedAvailability(tx, legs);
    plan = planLegs({
      shape: 'representment_restore',
      originalLegs: legs,
      claimantAccountId: '',
      amountCents: Number(request.amount_cents),
      totalCents: Number(request.amount_cents),
      availableByAccount: availability,
    });
  } else {
    const originalRefId = request.original_ref_id as string;
    const cap = await assertWithinOriginal(tx, originalRefId, Number(request.amount_cents), request.id);
    subjectTxnId = cap.subjectTxnId;
    originalCents = cap.originalCents;
    priorCents = cap.priorCents;
    const legs = await loadGroupLegs(tx, originalRefId);
    const claimant = legs.find((l) => l.direction === 'debit');
    const availability = await lockedAvailability(tx, legs);
    plan = planLegs({
      shape: request.shape,
      originalLegs: legs,
      claimantAccountId: claimant?.accountId ?? '',
      amountCents: Number(request.amount_cents),
      totalCents: originalCents,
      availableByAccount: availability,
    });
  }

  const reversalRefId = newId('ref');
  await postEntries(tx, {
    refId: reversalRefId,
    legs: plan.legs.map((l) => ({ ...l })),
    ...(request.shape === 'suspense_write_off'
      ? {}
      : { reversesRefId: request.original_ref_id as string }),
  });

  let suspensePositionId: string | null = null;
  if (plan.shortfall !== null) {
    suspensePositionId = newId('spn');
    await tx.query(
      `INSERT INTO suspense_positions
         (id, opened_by_ref_id, original_ref_id, dispute_id, shortfall_account_id,
          suspense_account_id, amount_cents)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        suspensePositionId, reversalRefId, request.original_ref_id,
        opts.disputeId ?? request.dispute_id, plan.shortfall.shortfallAccountId,
        SUSPENSE_ACCOUNT, plan.shortfall.amountCents,
      ],
    );
    await enqueueEvent(tx, {
      type: 'suspense.position_opened',
      aggregateId: suspensePositionId,
      payload: {
        positionId: suspensePositionId,
        amountCents: Number(plan.shortfall.amountCents),
        shortfallAccountId: plan.shortfall.shortfallAccountId,
        originalRefId: request.original_ref_id,
        disputeId: opts.disputeId ?? request.dispute_id,
      },
    });
  }

  await tx.query(
    `UPDATE reversal_requests SET status = 'executed', executed_ref_id = $2, executed_at = now()
      WHERE id = $1`,
    [requestId, reversalRefId],
  );

  if (request.shape === 'suspense_write_off') {
    await tx.query(
      `UPDATE suspense_positions SET status = 'written_off', resolved_ref_id = $2, resolved_at = now()
        WHERE id = $1`,
      [request.suspense_position_id, reversalRefId],
    );
    await enqueueEvent(tx, {
      type: 'suspense.position_written_off',
      aggregateId: request.suspense_position_id as string,
      payload: {
        positionId: request.suspense_position_id,
        amountCents: Number(request.amount_cents),
        resolvedRefId: reversalRefId,
        approvedByAgentId: request.approved_by_agent_id,
      },
    });
  } else if (subjectTxnId !== null) {
    // §6.3: the header is a projection for the read side; the entries are the record.
    const cumulative = priorCents + Number(request.amount_cents);
    const headerStatus = cumulative >= originalCents ? 'reversed' : 'partially_reversed';
    await tx.query(`UPDATE transactions SET status = $2, updated_at = now() WHERE id = $1`, [
      subjectTxnId,
      headerStatus,
    ]);
    await enqueueEvent(tx, {
      type: headerStatus === 'reversed' ? 'transaction.reversed' : 'transaction.partially_reversed',
      aggregateId: subjectTxnId,
      payload: {
        originalRefId: request.original_ref_id,
        reversalRefId,
        amountCents: Number(request.amount_cents),
        ...(headerStatus === 'reversed'
          ? { shape: request.shape, disputeId: request.dispute_id }
          : { cumulativeReversedCents: cumulative, originalAmountCents: originalCents }),
      },
    });
  }

  await writeAudit(tx, {
    correlationId: correlationId(),
    actorKind: 'agent',
    actorId: opts.actorId,
    actorScopes: [],
    action: 'reversal.execute',
    subjectKind: 'reversal_request',
    subjectId: requestId,
    before: { status: request.status },
    after: { status: 'executed', reversalRefId, suspensePositionId },
    reasonCode: request.reason_code,
  });

  return { reversalRefId, suspensePositionId, plan };
}

/** §6.8's expiry: an approval granted Monday must not execute Friday. */
export async function sweepReversalApprovals(now: Date = new Date()): Promise<{ expired: number }> {
  const { rowCount } = await query(
    `UPDATE reversal_requests SET status = 'expired'
      WHERE status IN ('pending_approval', 'approved') AND expires_at <= $1`,
    [now],
  );
  return { expired: rowCount ?? 0 };
}
