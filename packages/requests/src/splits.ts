/**
 * Split 08 §6.3/§6.4 — a bill split is a parent row plus N requests created in ONE
 * transaction; the deferred trigger proves the shares sum at commit. Parent status is
 * DERIVED from the children, never stored.
 */
import type { Principal } from '@app/auth';
import { AppError, ConflictError, newId, type Money } from '@app/core';
import { query, withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { requireKycApproved } from '@app/kyc';
import { allocateEven } from './allocate.ts';
import { resolvePayee } from './resolve.ts';
import type { PayeeIdentifier, RequestStatus, SplitParticipant, SplitStatus, SplitView } from './types.ts';

const EXPIRY_DAYS = 30;
const MAX_PARTICIPANTS = 25;
const MAX_AMOUNT = 100_000_000;

export interface CreateSplitCommand {
  totalCents: number;
  memo?: string;
  mode: 'even' | 'custom';
  participants: Array<{ payer: PayeeIdentifier; shareCents?: number }>;
}

function invalid(code: string, message: string): AppError {
  return new AppError({ code, httpStatus: 422, message });
}

export async function createSplit(p: Principal, cmd: CreateSplitCommand): Promise<SplitView> {
  await requireKycApproved(p.userId);
  if (!Number.isSafeInteger(cmd.totalCents) || cmd.totalCents <= 0 || cmd.totalCents > MAX_AMOUNT) {
    throw invalid('invalid_amount', 'totalCents must be a positive integer number of cents');
  }
  if (cmd.participants.length === 0) throw invalid('invalid_amount', 'at least one participant is required');
  if (cmd.participants.length > MAX_PARTICIPANTS) {
    throw invalid('too_many_participants', `at most ${MAX_PARTICIPANTS} participants`);
  }

  // Resolution first: one unresolvable payee aborts the whole split, before any row exists.
  const resolved = await Promise.all(cmd.participants.map((x) => resolvePayee(x.payer)));
  const ids = resolved.map((r) => r.userId);
  if (new Set(ids).size !== ids.length) {
    throw invalid('duplicate_participant', 'the same payer appears twice');
  }
  if (ids.includes(p.userId)) {
    // §2: the creator already paid their share — total_cents is what is collected from OTHERS.
    throw invalid('self_request', 'the creator cannot be a participant of their own split');
  }

  let shares: number[];
  if (cmd.mode === 'even') {
    shares = allocateEven(cmd.totalCents, ids.length);
  } else {
    if (cmd.participants.some((x) => x.shareCents === undefined)) {
      throw invalid('shares_required_for_custom', 'every participant needs shareCents in custom mode');
    }
    shares = cmd.participants.map((x) => x.shareCents as number);
    if (shares.some((s) => !Number.isSafeInteger(s) || s < 0)) {
      throw invalid('invalid_amount', 'shareCents must be non-negative integers');
    }
    if (shares.reduce((a, b) => a + b, 0) !== cmd.totalCents) {
      throw invalid('shares_do_not_sum_to_total', 'shares must sum exactly to totalCents');
    }
  }

  const splitId = newId('spl');
  await withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO bill_splits (id, creator_id, total_cents, mode, memo)
       VALUES ($1, $2, $3, $4, $5)`,
      [splitId, p.userId, cmd.totalCents, cmd.mode, cmd.memo ?? null],
    );
    for (let i = 0; i < ids.length; i += 1) {
      const share = shares[i] as number;
      let requestId: string | null = null;
      if (share > 0) {
        requestId = newId('req');
        const { rows } = await tx.query<{ expires_at: Date }>(
          `INSERT INTO money_requests
             (id, requester_id, payer_id, amount_cents, note, split_id, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7))
           RETURNING expires_at`,
          [requestId, p.userId, ids[i], share, cmd.memo ?? null, splitId, EXPIRY_DAYS],
        );
        await enqueueEvent(tx, {
          type: 'request.created',
          aggregateId: requestId,
          payload: {
            requestId,
            requesterId: p.userId,
            payerId: ids[i],
            amountCents: share,
            note: cmd.memo ?? null,
            expiresAt: rows[0]?.expires_at.toISOString(),
            splitId,
          },
        });
      }
      // A 0-share participant stays on the roster with nothing to accept (§6.3).
      await tx.query(
        `INSERT INTO split_participants (split_id, position, payer_id, share_cents, request_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [splitId, i, ids[i], share, requestId],
      );
    }
    // The deferred trigger checks Σ shares = total once, at commit.
  });
  return getSplitById(splitId);
}

interface ParticipantRow {
  position: number;
  payer_id: string;
  share_cents: string;
  request_id: string | null;
  status: RequestStatus | null;
}

async function loadSplit(splitId: string): Promise<{
  id: string;
  creator_id: string;
  total_cents: string;
  currency: 'USD';
  mode: 'even' | 'custom';
  memo: string | null;
  cancelled_at: Date | null;
  created_at: Date;
} | null> {
  const { rows } = await query<{
    id: string; creator_id: string; total_cents: string; currency: 'USD';
    mode: 'even' | 'custom'; memo: string | null; cancelled_at: Date | null; created_at: Date;
  }>(`SELECT * FROM bill_splits WHERE id = $1`, [splitId]);
  return rows[0] ?? null;
}

async function getSplitById(splitId: string): Promise<SplitView> {
  const split = await loadSplit(splitId);
  if (split === null) {
    throw new AppError({ code: 'split_not_found', httpStatus: 404, message: 'no such split' });
  }
  const { rows: parts } = await query<ParticipantRow>(
    `SELECT p.position, p.payer_id, p.share_cents::text AS share_cents, p.request_id, r.status
       FROM split_participants p LEFT JOIN money_requests r ON r.id = p.request_id
      WHERE p.split_id = $1 ORDER BY p.position`,
    [splitId],
  );

  const participants: SplitParticipant[] = parts.map((row) => ({
    position: row.position,
    payerId: row.payer_id,
    shareCents: Number(row.share_cents) as Money,
    ...(row.request_id !== null ? { requestId: row.request_id } : {}),
    status: row.request_id === null ? 'nothing_owed' : (row.status as RequestStatus),
  }));

  // §6.4, derived: cancelled > settled > open > closed_unsettled.
  const satisfied = (x: SplitParticipant): boolean => x.status === 'accepted' || x.status === 'nothing_owed';
  const status: SplitStatus =
    split.cancelled_at !== null
      ? 'cancelled'
      : participants.every(satisfied)
        ? 'settled'
        : participants.some((x) => x.status === 'pending')
          ? 'open'
          : 'closed_unsettled';
  const collected = participants
    .filter(satisfied)
    .reduce((a, x) => a + Number(x.shareCents), 0);

  return {
    id: split.id,
    creatorId: split.creator_id,
    totalCents: Number(split.total_cents) as Money,
    currency: split.currency,
    mode: split.mode,
    ...(split.memo !== null ? { memo: split.memo } : {}),
    status,
    collectedCents: collected as Money,
    outstandingCents: (Number(split.total_cents) - collected) as Money,
    participants,
    createdAt: split.created_at,
    ...(split.cancelled_at !== null ? { cancelledAt: split.cancelled_at } : {}),
  };
}

export async function getSplit(p: Principal, splitId: string): Promise<SplitView> {
  const view = await getSplitById(splitId);
  const isParty = view.creatorId === p.userId || view.participants.some((x) => x.payerId === p.userId);
  if (!isParty) {
    throw new AppError({ code: 'split_not_found', httpStatus: 404, message: 'no such split' });
  }
  return view;
}

/** Cancel every still-pending child; accepted children are untouched — that money moved. */
export async function cancelSplit(p: Principal, splitId: string): Promise<SplitView> {
  await withTransaction(async (tx) => {
    const { rows } = await tx.query<{ creator_id: string; cancelled_at: Date | null }>(
      `SELECT creator_id, cancelled_at FROM bill_splits WHERE id = $1 FOR UPDATE`,
      [splitId],
    );
    const split = rows[0];
    if (split === undefined) {
      throw new AppError({ code: 'split_not_found', httpStatus: 404, message: 'no such split' });
    }
    if (split.creator_id !== p.userId) {
      throw new AppError({ code: 'not_the_requester', httpStatus: 403, message: 'only the creator may cancel' });
    }
    if (split.cancelled_at !== null) {
      throw new ConflictError('split_not_open', 'this split is already cancelled');
    }
    await tx.query(`UPDATE bill_splits SET cancelled_at = now() WHERE id = $1`, [splitId]);
    const { rows: children } = await tx.query<{
      id: string; requester_id: string; payer_id: string; amount_cents: string;
    }>(
      `UPDATE money_requests SET status = 'cancelled', resolved_at = now()
        WHERE split_id = $1 AND status = 'pending'
        RETURNING id, requester_id, payer_id, amount_cents::text AS amount_cents`,
      [splitId],
    );
    for (const child of children) {
      await enqueueEvent(tx, {
        type: 'request.cancelled',
        aggregateId: child.id,
        payload: {
          requestId: child.id,
          requesterId: child.requester_id,
          payerId: child.payer_id,
          amountCents: Number(child.amount_cents),
          splitId,
        },
      });
    }
  });
  return getSplitById(splitId);
}
