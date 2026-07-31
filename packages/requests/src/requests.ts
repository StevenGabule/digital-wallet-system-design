/**
 * Split 08 §6.1/§6.2 — the request lifecycle. A request holds no money: creating one writes
 * one row and one event. Acceptance is the only money-moving path and it reaches the ledger
 * exclusively through 02's `executeP2PTransferInTx`, inside the SAME transaction that flips
 * the row (plan D1/D2). Gates run before the transaction opens — 02 §4.6 rule 1.
 */
import type { Principal } from '@app/auth';
import { AppError, ConflictError, correlationId, newId, type Money } from '@app/core';
import { query, withTransaction, type Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import {
  assessWithDeadline,
  executeP2PTransferInTx,
  RiskBlockedError,
  type P2PTransferResult,
} from '@app/ledger';
import { requireKycApproved } from '@app/kyc';
import { resolvePayee } from './resolve.ts';
import { mapRequest, type MoneyRequest, type PayeeIdentifier, type RequestDeps, type RequestRow, type RequestStatus } from './types.ts';

const EXPIRY_DAYS = 30; // §6.5: an engineering default — one constant, one fixture
const MAX_AMOUNT = 100_000_000; // 02's $1M cap, checked here so create fails fast

export interface CreateRequestCommand {
  payer: PayeeIdentifier;
  amountCents: number;
  note?: string;
}

function assertAmount(cents: number): void {
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_AMOUNT) {
    throw new AppError({ code: 'invalid_amount', httpStatus: 422, message: 'amountCents must be a positive integer number of cents' });
  }
}

function eventPayload(r: RequestRow): Record<string, unknown> {
  return {
    requestId: r.id,
    requesterId: r.requester_id,
    payerId: r.payer_id,
    amountCents: Number(r.amount_cents),
    ...(r.split_id !== null ? { splitId: r.split_id } : {}),
  };
}

export async function createRequest(p: Principal, cmd: CreateRequestCommand): Promise<MoneyRequest> {
  await requireKycApproved(p.userId); // §6.6: an unverified user cannot solicit money
  assertAmount(cmd.amountCents);
  if (cmd.note !== undefined && cmd.note.length > 140) {
    throw new AppError({ code: 'invalid_amount', httpStatus: 422, message: 'note must be 140 characters or fewer' });
  }
  const payer = await resolvePayee(cmd.payer);
  if (payer.userId === p.userId) {
    throw new AppError({ code: 'self_request', httpStatus: 422, message: 'you cannot request money from yourself' });
  }

  return withTransaction(async (tx) => {
    const { rows } = await tx.query<RequestRow>(
      `INSERT INTO money_requests (id, requester_id, payer_id, amount_cents, note, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6))
       RETURNING *`,
      [newId('req'), p.userId, payer.userId, cmd.amountCents, cmd.note ?? null, EXPIRY_DAYS],
    );
    const row = rows[0] as RequestRow;
    await enqueueEvent(tx, {
      type: 'request.created',
      aggregateId: row.id,
      payload: {
        ...eventPayload(row),
        note: row.note,
        expiresAt: row.expires_at.toISOString(),
      },
    });
    return mapRequest(row);
  });
}

async function loadRequest(id: string): Promise<RequestRow | null> {
  const { rows } = await query<RequestRow>(`SELECT * FROM money_requests WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

async function lockRequest(tx: Tx, id: string): Promise<RequestRow> {
  const { rows } = await tx.query<RequestRow>(
    `SELECT * FROM money_requests WHERE id = $1 FOR UPDATE`,
    [id],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new AppError({ code: 'request_not_found', httpStatus: 404, message: 'no such request' });
  }
  return row;
}

function assertPending(row: RequestRow, now: Date): void {
  if (row.status !== 'pending') {
    throw new ConflictError('request_not_pending', 'this request is already resolved');
  }
  // §6.5 gate 1: independent of the sweeper — correctness never depends on a job having run.
  if (now.getTime() >= row.expires_at.getTime()) {
    throw new ConflictError('request_expired', 'this request has expired');
  }
}

export interface AcceptClientFacts {
  idempotencyKey?: string;
  deviceId?: string;
  ip?: string;
}

export interface AcceptResult {
  request: MoneyRequest;
  transfer: P2PTransferResult;
}

/** §6.2 — the money-moving endpoint, three-phase per plan D2. */
export async function acceptRequest(
  p: Principal,
  requestId: string,
  deps: RequestDeps,
  client: AcceptClientFacts = {},
): Promise<AcceptResult> {
  // Phase 1 — cheap validation on a plain read; every check re-runs under the lock.
  const peek = await loadRequest(requestId);
  if (peek === null) {
    throw new AppError({ code: 'request_not_found', httpStatus: 404, message: 'no such request' });
  }
  if (peek.payer_id !== p.userId) {
    throw new AppError({ code: 'not_the_payer', httpStatus: 403, message: 'only the payer may accept' });
  }
  assertPending(peek, new Date());

  // Phase 2 — identity screening + risk, BEFORE the transaction (02 §4.6 / 06's contract).
  const refId = newId('ref');
  const transferId = newId('txn');
  const screening = await deps.identityGate.screen({
    refId,
    initiatorUserId: peek.payer_id,
    counterpartyUserIds: [peek.requester_id],
    amountCents: Number(peek.amount_cents) as Money,
  });
  const { rows: wallets } = await query<{ id: string; owner_id: string }>(
    `SELECT id, owner_id FROM accounts
      WHERE kind = 'user_wallet' AND owner_id = ANY($1) AND currency = 'USD'`,
    [[peek.payer_id, peek.requester_id]],
  );
  const fromAccountId = wallets.find((w) => w.owner_id === peek.payer_id)?.id ?? '';
  const toAccountId = wallets.find((w) => w.owner_id === peek.requester_id)?.id ?? '';
  const decision = await assessWithDeadline(deps.riskGate, {
    action: 'p2p_transfer', // an acceptance IS a p2p transfer (plan D2)
    principal: p,
    fromAccountId,
    toAccountId,
    amountCents: Number(peek.amount_cents) as Money,
    currency: 'USD',
    idempotencyKey: client.idempotencyKey ?? '',
    correlationId: correlationId(),
    occurredAt: new Date(),
    ...(client.deviceId !== undefined ? { deviceId: client.deviceId } : {}),
    ...(client.ip !== undefined ? { ipAddress: client.ip } : {}),
  });
  if (decision.decision === 'block') throw new RiskBlockedError(decision.reason);

  // Phase 3 — the flip and the ledger write commit together, or neither does (§6.2).
  return withTransaction(
    async (tx) => {
      const row = lockThenRecheck(await lockRequest(tx, requestId), p);
      await screening.persist(tx); // evidence and entries share a fate (03 §6.5)
      const transfer = await executeP2PTransferInTx(tx, {
        initiatorId: row.payer_id,
        fromUserId: row.payer_id,
        toUserId: row.requester_id,
        amountCents: Number(row.amount_cents) as Money,
        currency: row.currency,
        ...(row.note !== null ? { note: row.note } : {}),
        refId,
        transferId,
      });
      const { rows: updated } = await tx.query<RequestRow>(
        `UPDATE money_requests SET status = 'accepted', transfer_id = $2, resolved_at = now()
          WHERE id = $1 RETURNING *`,
        [requestId, transfer.transferId],
      );
      const accepted = updated[0] as RequestRow;
      await enqueueEvent(tx, {
        type: 'request.accepted',
        aggregateId: requestId,
        payload: { ...eventPayload(accepted), transferId: transfer.transferId },
      });
      if (accepted.split_id !== null && (await isSplitSettled(tx, accepted.split_id))) {
        const { rows: split } = await tx.query<{ creator_id: string; total_cents: string }>(
          `SELECT creator_id, total_cents::text AS total_cents FROM bill_splits WHERE id = $1`,
          [accepted.split_id],
        );
        const { rows: count } = await tx.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM split_participants WHERE split_id = $1`,
          [accepted.split_id],
        );
        await enqueueEvent(tx, {
          type: 'split.settled',
          aggregateId: accepted.split_id,
          payload: {
            splitId: accepted.split_id,
            creatorId: split[0]?.creator_id,
            totalCents: Number(split[0]?.total_cents),
            participantCount: Number(count[0]?.n),
          },
        });
      }
      return { request: mapRequest(accepted), transfer };
    },
    { isolation: 'serializable' },
  );
}

function lockThenRecheck(row: RequestRow, p: Principal): RequestRow {
  if (row.payer_id !== p.userId) {
    throw new AppError({ code: 'not_the_payer', httpStatus: 403, message: 'only the payer may accept' });
  }
  assertPending(row, new Date());
  return row;
}

/** §6.4's aggregate: settled iff no participant-backed request is anything but accepted. */
export async function isSplitSettled(tx: Tx, splitId: string): Promise<boolean> {
  const { rows } = await tx.query<{ settled: boolean }>(
    `SELECT NOT EXISTS (
       SELECT 1 FROM split_participants p JOIN money_requests r ON r.id = p.request_id
        WHERE p.split_id = $1 AND r.status <> 'accepted') AS settled`,
    [splitId],
  );
  return rows[0]?.settled === true;
}

/** decline / cancel share a shape: terminal flip, replay-safe (§5: repeat → same body). */
async function flip(
  requestId: string,
  p: Principal,
  opts: {
    to: Extract<RequestStatus, 'declined' | 'cancelled'>;
    actorColumn: 'payer_id' | 'requester_id';
    forbiddenCode: 'not_the_payer' | 'not_the_requester';
    event: 'request.declined' | 'request.cancelled';
    checkExpiry: boolean;
  },
): Promise<MoneyRequest> {
  return withTransaction(async (tx) => {
    const row = await lockRequest(tx, requestId);
    if (row[opts.actorColumn] !== p.userId) {
      throw new AppError({ code: opts.forbiddenCode, httpStatus: 403, message: 'not yours to resolve' });
    }
    if (row.status === opts.to) return mapRequest(row); // idempotent replay, 200
    if (row.status !== 'pending') {
      throw new ConflictError('request_not_pending', 'this request is already resolved');
    }
    if (opts.checkExpiry && Date.now() >= row.expires_at.getTime()) {
      throw new ConflictError('request_expired', 'this request has expired');
    }
    const { rows } = await tx.query<RequestRow>(
      `UPDATE money_requests SET status = $2, resolved_at = now() WHERE id = $1 RETURNING *`,
      [requestId, opts.to],
    );
    const flipped = rows[0] as RequestRow;
    await enqueueEvent(tx, { type: opts.event, aggregateId: requestId, payload: eventPayload(flipped) });
    return mapRequest(flipped);
  });
}

export function declineRequest(p: Principal, requestId: string): Promise<MoneyRequest> {
  return flip(requestId, p, {
    to: 'declined',
    actorColumn: 'payer_id',
    forbiddenCode: 'not_the_payer',
    event: 'request.declined',
    checkExpiry: true, // §6.5: decline past expiry is 409 request_expired
  });
}

export function cancelRequest(p: Principal, requestId: string): Promise<MoneyRequest> {
  return flip(requestId, p, {
    to: 'cancelled',
    actorColumn: 'requester_id',
    forbiddenCode: 'not_the_requester',
    event: 'request.cancelled',
    checkExpiry: false, // cancelling an about-to-expire request is harmless bookkeeping
  });
}

export async function getRequest(p: Principal, requestId: string): Promise<MoneyRequest> {
  const row = await loadRequest(requestId);
  if (row === null || (row.requester_id !== p.userId && row.payer_id !== p.userId)) {
    // 404 for strangers: existence is not theirs to learn (§5).
    throw new AppError({ code: 'request_not_found', httpStatus: 404, message: 'no such request' });
  }
  return mapRequest(row);
}

export interface ListRequestsQuery {
  role: 'payer' | 'requester';
  status?: RequestStatus[];
  cursor?: string;
  limit?: number;
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

export async function listRequests(p: Principal, q: ListRequestsQuery): Promise<Page<MoneyRequest>> {
  const limit = Math.min(Math.max(q.limit ?? 25, 1), 100);
  const column = q.role === 'payer' ? 'payer_id' : 'requester_id';
  let cursorCreatedAt: Date | null = null;
  let cursorId: string | null = null;
  if (q.cursor !== undefined) {
    try {
      const [iso, id] = JSON.parse(Buffer.from(q.cursor, 'base64url').toString('utf8')) as [string, string];
      cursorCreatedAt = new Date(iso);
      cursorId = id;
    } catch {
      throw new AppError({ code: 'invalid_cursor', httpStatus: 422, message: 'malformed cursor' });
    }
  }
  const { rows } = await query<RequestRow>(
    `SELECT * FROM money_requests
      WHERE ${column} = $1
        AND ($2::text[] IS NULL OR status = ANY($2))
        AND ($3::timestamptz IS NULL OR (created_at, id) < ($3, $4))
      ORDER BY created_at DESC, id DESC
      LIMIT $5`,
    [p.userId, q.status ?? null, cursorCreatedAt, cursorId, limit + 1],
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(mapRequest),
    ...(rows.length > limit && last !== undefined
      ? {
          nextCursor: Buffer.from(
            JSON.stringify([last.created_at.toISOString(), last.id]),
            'utf8',
          ).toString('base64url'),
        }
      : {}),
  };
}

/** §6.5's materializer — never a gate. Idempotent by its WHERE; SKIP LOCKED for two workers. */
export async function sweepExpiredRequests(limit = 100): Promise<{ expired: number }> {
  return withTransaction(async (tx) => {
    const { rows } = await tx.query<RequestRow>(
      `WITH due AS (
         SELECT id FROM money_requests
          WHERE status = 'pending' AND expires_at <= now()
          ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       UPDATE money_requests m SET status = 'expired', resolved_at = now()
         FROM due WHERE m.id = due.id RETURNING m.*`,
      [limit],
    );
    for (const row of rows) {
      await enqueueEvent(tx, { type: 'request.expired', aggregateId: row.id, payload: eventPayload(row) });
    }
    return { expired: rows.length };
  });
}
