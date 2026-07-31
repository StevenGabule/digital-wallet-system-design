import { correlationId, type Money, newId, ValidationError } from '@app/core';
import { query, type Tx, withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import type { Principal } from '@app/auth';
import {
  AmountOutOfRangeError,
  ForbiddenWalletError,
  QrAmountMismatchError,
  RecipientNotFoundError,
  RiskBlockedError,
  SelfTransferError,
} from './errors.ts';
import { postEntries } from './post-entries.ts';
import {
  assessWithDeadline,
  type IdentityGate,
  type RiskGate,
  type WalletDirectory,
} from './ports.ts';
import { verifyP2pQr } from './qr.ts';

/** §5.1: `amountCents` outside [1, 100_000_000] — the $1M v1 cap. */
const MIN_AMOUNT = 1;
const MAX_AMOUNT = 100_000_000;

export interface TransferRequest {
  fromWalletId?: string;
  toHandle?: string;
  toPhone?: string;
  toQr?: string;
  amountCents: number;
  currency: string;
  note?: string;
}

export interface TransferResult {
  transferId: string;
  status: 'completed';
  amountCents: number;
  currency: string;
  newAvailableBalanceCents: number;
  createdAt: string;
}

export interface TransferDeps {
  directory: WalletDirectory;
  riskGate: RiskGate;
  identityGate: IdentityGate;
}

/** Exactly one recipient selector, validated before anything else touches the database. */
function selectorCount(body: TransferRequest): number {
  return [body.toHandle, body.toPhone, body.toQr].filter((v) => v !== undefined).length;
}

/**
 * The §5.1 flow. Ordered so that everything cheap and everything NETWORKED happens before the
 * transaction opens — §4.6 rule 1: holding account row locks across a call to another service
 * converts a slow dependency into ledger-wide lock contention.
 */
export interface TransferClientFacts {
  idempotencyKey?: string;
  deviceId?: string;
  ip?: string;
}

// ── Split 08 (its plan D1): the composable in-tx half ─────────────────────────────────────

export interface P2PTransferInput {
  /** Who caused the movement — the payer. Lands on the transactions header. */
  initiatorId: string;
  fromUserId: string;
  toUserId: string;
  amountCents: Money;
  currency: 'USD';
  note?: string;
  /** Caller-minted when identity screening ran against it — evidence and entries share a ref. */
  refId?: string;
  transferId?: string;
}

export interface P2PTransferResult {
  transferId: string;
  refId: string;
  fromAvailableCents: Money;
  toAvailableCents: Money;
  createdAt: Date;
}

/**
 * The in-transaction half of the §5.1 flow, callable inside a CALLER-supplied transaction so
 * the caller's state change and the ledger write commit together (08 §6.2). GATES ARE THE
 * CALLER'S JOB, run BEFORE the transaction opens (§4.6 rule 1 / 06's contract):
 * `identityGate.screen(...)` + `assessWithDeadline(...)`, with `screening.persist(tx)` on
 * this same tx. `executeTransfer` below is the canonical caller and the pin for that order.
 */
export async function executeP2PTransferInTx(
  tx: Tx,
  input: P2PTransferInput,
): Promise<P2PTransferResult> {
  if (
    !Number.isSafeInteger(input.amountCents) ||
    input.amountCents < MIN_AMOUNT ||
    input.amountCents > MAX_AMOUNT
  ) {
    throw new AmountOutOfRangeError({ min: MIN_AMOUNT, max: MAX_AMOUNT });
  }
  if (input.fromUserId === input.toUserId) throw new SelfTransferError();

  const { rows: wallets } = await tx.query<{ id: string; owner_id: string }>(
    `SELECT id, owner_id FROM accounts
      WHERE kind = 'user_wallet' AND owner_id = ANY($1) AND currency = $2`,
    [[input.fromUserId, input.toUserId], input.currency],
  );
  const from = wallets.find((w) => w.owner_id === input.fromUserId);
  const to = wallets.find((w) => w.owner_id === input.toUserId);
  if (from === undefined || to === undefined) throw new RecipientNotFoundError();

  const transferId = input.transferId ?? newId('txn');
  const refId = input.refId ?? newId('ref');
  const balances = await postEntries(tx, {
    refId,
    legs: [
      { accountId: from.id, direction: 'debit', amountCents: input.amountCents },
      { accountId: to.id, direction: 'credit', amountCents: input.amountCents },
    ],
  });

  const header = await tx.query<{ created_at: Date }>(
    `INSERT INTO transactions
       (id, type, status, initiator_id, counterparty_id, amount_cents, currency, ref_id, note)
     VALUES ($1, 'p2p_transfer', 'completed', $2, $3, $4, $5, $6, $7)
     RETURNING created_at`,
    [
      transferId,
      input.initiatorId,
      input.toUserId,
      input.amountCents,
      input.currency,
      refId,
      input.note ?? null,
    ],
  );
  const createdAt = header.rows[0]?.created_at;
  if (createdAt === undefined) throw new Error('executeP2PTransferInTx: header INSERT returned nothing');

  await enqueueEvent(tx, {
    type: 'transfer.completed',
    aggregateId: transferId,
    payload: {
      transferId,
      refId,
      type: 'p2p_transfer',
      fromAccountId: from.id,
      toAccountId: to.id,
      initiatorId: input.initiatorId,
      counterpartyId: input.toUserId,
      amountCents: Number(input.amountCents),
      currency: input.currency,
      note: input.note ?? null,
      occurredAt: createdAt.toISOString(),
    },
  });

  const avail = (accountId: string): Money => {
    const post = balances.get(accountId);
    if (post === undefined) return 0 as Money;
    return Number(post.balanceCents + (post.pendingCents < 0n ? post.pendingCents : 0n)) as Money;
  };
  return {
    transferId,
    refId,
    fromAvailableCents: avail(from.id),
    toAvailableCents: avail(to.id),
    createdAt,
  };
}

export async function executeTransfer(
  principal: Principal,
  body: TransferRequest,
  deps: TransferDeps,
  client: TransferClientFacts = {},
): Promise<TransferResult> {
  const selectors = selectorCount(body);
  if (selectors !== 1) {
    throw new ValidationError('exactly one of toHandle, toPhone or toQr is required', {
      selectors,
    });
  }
  if (!Number.isSafeInteger(body.amountCents)) {
    throw new ValidationError('amountCents must be an integer number of cents');
  }
  if (body.amountCents < MIN_AMOUNT || body.amountCents > MAX_AMOUNT) {
    throw new AmountOutOfRangeError({ min: MIN_AMOUNT, max: MAX_AMOUNT });
  }
  if (body.note !== undefined && body.note.length > 280) {
    throw new ValidationError('note must be 280 characters or fewer');
  }

  // Sender wallet. `fromWalletId` is optional and defaults to the principal's own.
  const senderRows = await query<{ id: string; owner_id: string; currency: string }>(
    `SELECT id, owner_id, currency FROM accounts
      WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = $2`,
    [principal.userId, body.currency],
  );
  const sender = senderRows.rows[0];
  if (sender === undefined) throw new RecipientNotFoundError();
  if (body.fromWalletId !== undefined && body.fromWalletId !== sender.id) {
    // 403, not 404: the caller named a wallet, and the answer is that it is not theirs.
    throw new ForbiddenWalletError();
  }

  // Recipient resolution, including QR verification — all outside the transaction.
  let handle = body.toHandle;
  let qrAmount: number | undefined;
  if (body.toQr !== undefined) {
    const nowRows = await query<{ now: string }>(`SELECT EXTRACT(EPOCH FROM now())::bigint AS now`);
    // Database clock for the expiry check, per §3.1.
    const payload = verifyP2pQr(body.toQr, Number(nowRows.rows[0]?.now ?? 0));
    handle = payload.h;
    qrAmount = payload.a;
  }
  if (qrAmount !== undefined && qrAmount !== body.amountCents) {
    // The server never silently prefers one over the other: a payment for a different amount
    // than the one displayed is the whole attack.
    throw new QrAmountMismatchError();
  }

  const resolved =
    handle !== undefined
      ? await deps.directory.resolveByHandle(handle)
      : await deps.directory.resolveByPhone(body.toPhone ?? '');
  if (resolved === null) throw new RecipientNotFoundError();
  if (resolved.accountId === sender.id) throw new SelfTransferError();

  const transferId = newId('txn');
  const refId = newId('ref');

  // Split 03's gate + counterparty screening, BEFORE the risk gate (06's call contract 3:
  // identity first) and before the transaction opens. Throws 03's coded 403s/503 unchanged.
  const screening = await deps.identityGate.screen({
    refId,
    initiatorUserId: principal.userId,
    counterpartyUserIds: [resolved.userId],
    amountCents: body.amountCents as Money,
  });

  // §4.6 rule 1: BEFORE the transaction opens, never inside it.
  const decision = await assessWithDeadline(deps.riskGate, {
    action: 'p2p_transfer',
    principal,
    fromAccountId: sender.id,
    toAccountId: resolved.accountId,
    amountCents: body.amountCents as Money,
    currency: 'USD',
    // Split 06: real client facts — velocity dedupe keys on the Idempotency-Key, device/IP
    // rules skip when the fact is absent rather than blocking.
    idempotencyKey: client.idempotencyKey ?? '',
    correlationId: correlationId(),
    occurredAt: new Date(),
    ...(client.deviceId !== undefined ? { deviceId: client.deviceId } : {}),
    ...(client.ip !== undefined ? { ipAddress: client.ip } : {}),
  });
  if (decision.decision === 'block') throw new RiskBlockedError(decision.reason);

  return withTransaction(
    async (tx: Tx) => {
      // Evidence and entries share a fate (03 §6.5's persistence contract).
      await screening.persist(tx);
      const t = await executeP2PTransferInTx(tx, {
        initiatorId: principal.userId,
        fromUserId: principal.userId,
        toUserId: resolved.userId,
        amountCents: body.amountCents as Money,
        currency: body.currency as 'USD',
        ...(body.note !== undefined ? { note: body.note } : {}),
        refId, // pre-minted: the screening above ran against it
        transferId,
      });

      return {
        transferId: t.transferId,
        status: 'completed' as const,
        amountCents: body.amountCents,
        currency: body.currency,
        // A RECEIPT, not a live balance — §5.1. The replay of this response returns this same
        // number even months later, which is why GET /v1/wallets/me exists.
        newAvailableBalanceCents: Number(t.fromAvailableCents),
        createdAt: t.createdAt.toISOString(),
      };
    },
    { isolation: 'serializable' },
  );
}
