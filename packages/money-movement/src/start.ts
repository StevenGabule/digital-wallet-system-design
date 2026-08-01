/**
 * §6.2 step 1 — the synchronous prefix: KYC gate → funding source → risk gate → saga row →
 * `placeHold`, one `withTransaction`. Returns as soon as funds are reserved; the rail is
 * NEVER called on the request thread.
 */
import { AppError, correlationId, newId, type Money } from '@app/core';
import type { Principal } from '@app/auth';
import { query, withTransaction, type Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { requireKycApproved } from '@app/kyc';
import {
  assessWithDeadline,
  placeHold,
  InsufficientFundsError,
  RiskBlockedError,
  type RiskGate,
} from '@app/ledger';
import { fundingSourceReader } from '@app/rails';
import { mapSaga, type SagaRow } from './repo.ts';
import type { SagaStatus } from './types.ts';
import type { MoneySaga, SagaKind } from './types.ts';

export interface StartMovementInput {
  principal: Principal;
  fundingSourceId: string;
  amountCents: Money;
  currency: 'USD';
  deviceId?: string;
  ip?: string;
  idempotencyKey?: string;
}

export interface StartPayoutInput {
  actorId: string;
  merchantPayoutAccountId: string;
  fundingSourceId: string;
  amountCents: Money;
  currency: 'USD';
}

export interface StartDeps {
  riskGate: RiskGate;
}

const MIN_AMOUNT_CENTS = 100;
const MAX_AMOUNT_CENTS = 500_000;
const HOLD_TTL_MS = 3_600_000;
const FUNDING_CLEARING = 'acc_funding_clearing_usd';
const PAYOUT_CLEARING = 'acc_payout_clearing_usd';

function validateAmount(amountCents: number): void {
  if (!Number.isSafeInteger(amountCents)) {
    throw new AppError({ code: 'validation_failed', httpStatus: 400, message: 'amountCents must be an integer' });
  }
  if (amountCents < MIN_AMOUNT_CENTS) {
    throw new AppError({ code: 'amount_below_minimum', httpStatus: 422, message: 'minimum is 100 cents' });
  }
  if (amountCents > MAX_AMOUNT_CENTS) {
    throw new AppError({ code: 'amount_above_limit', httpStatus: 422, message: 'maximum is 500000 cents per transaction' });
  }
}

async function walletAccountId(userId: string): Promise<string> {
  const { rows } = await query<{ id: string }>(
    `SELECT id FROM accounts WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = 'USD'`,
    [userId],
  );
  const id = rows[0]?.id;
  if (id === undefined) {
    throw new AppError({ code: 'wallet_not_found', httpStatus: 404, message: 'no wallet for this user' });
  }
  return id;
}

async function start(
  kind: SagaKind,
  args: {
    initiatorId: string;
    sourceAccountId: string;
    destinationAccountId: string;
    fundingSourceId: string;
    amountCents: Money;
    holdAccountId: string;
  },
): Promise<MoneySaga> {
  const sagaId = newId('sag');
  const refId = newId('ref');
  const txnId = newId('txn'); // minted at reserve so the 202 carries it (§5.1's topupId)
  const rail: 'bank' | 'card' = kind === 'topup' ? await railKindOf(args.fundingSourceId) : 'bank';

  return withTransaction(
    async (tx) => {
      const { rows } = await tx.query<SagaRow>(
        `INSERT INTO money_sagas
           (id, kind, status, rail, initiator_id, source_account_id, destination_account_id,
            funding_source_id, amount_cents, ref_id, txn_id, rail_idempotency_key, next_attempt_at,
            correlation_id)
         VALUES ($1, $2, 'reserved', $3, $4, $5, $6, $7, $8, $9, $10, $11, now(), $12)
         RETURNING *`,
        [
          sagaId,
          kind,
          rail,
          args.initiatorId,
          args.sourceAccountId,
          args.destinationAccountId,
          args.fundingSourceId,
          Number(args.amountCents),
          refId,
          txnId,
          `${sagaId}:submit_rail`,
          correlationId(),
        ],
      );
      const hold = await placeHold(tx, {
        accountId: args.holdAccountId,
        amountCents: args.amountCents,
        sagaId,
        expiresAt: new Date(Date.now() + HOLD_TTL_MS),
      });
      await tx.query(`UPDATE money_sagas SET hold_id = $2, updated_at = now() WHERE id = $1`, [
        sagaId,
        hold.id,
      ]);
      await tx.query(
        `INSERT INTO saga_step_executions
           (saga_id, step, attempt, status, idempotency_key, request_hash, finished_at)
         VALUES ($1, 'reserve', 1, 'succeeded', $1, $2, now())`,
        [sagaId, refId],
      );
      await enqueueEvent(tx, {
        type: kind === 'topup' ? 'topup.initiated' : 'cashout.initiated',
        aggregateId: sagaId,
        payload: {
          sagaId,
          txnId: null,
          userId: args.initiatorId,
          amountCents: Number(args.amountCents),
          fundingSourceId: args.fundingSourceId,
          refId,
        },
      });
      const inserted = rows[0];
      if (inserted === undefined) throw new Error('saga INSERT returned no rows');
      return mapSaga({ ...inserted, hold_id: hold.id });
    },
    { isolation: 'serializable' },
  );
}

async function railKindOf(fundingSourceId: string): Promise<'bank' | 'card'> {
  const source = await fundingSourceReader.get(fundingSourceId);
  return source?.kind ?? 'bank';
}

async function gateAndResolve(
  input: StartMovementInput,
  action: 'topup' | 'withdrawal',
  deps: StartDeps,
  accounts: { from: string; to: string },
): Promise<void> {
  await requireKycApproved(input.principal.userId);
  // Ownership + usability, OUTSIDE the reserve tx (a read; requireUsable's lock protects
  // the saga paths that mutate — here a 404/409 answer is all the request needs).
  const source = await fundingSourceReader.get(input.fundingSourceId);
  if (source === null || source.userId !== input.principal.userId) {
    throw new AppError({ code: 'funding_source_not_found', httpStatus: 404, message: 'no such funding source' });
  }
  if (source.status !== 'active') {
    throw new AppError({ code: 'funding_source_unusable', httpStatus: 409, message: 'this funding source cannot be used' });
  }
  if (action === 'withdrawal' && source.kind !== 'bank') {
    throw new AppError({ code: 'funding_source_not_a_bank', httpStatus: 422, message: 'cash-outs are bank-only' });
  }
  const decision = await assessWithDeadline(deps.riskGate, {
    action,
    principal: input.principal,
    fromAccountId: accounts.from,
    toAccountId: accounts.to,
    amountCents: input.amountCents,
    currency: 'USD',
    idempotencyKey: input.idempotencyKey ?? '',
    correlationId: correlationId(),
    occurredAt: new Date(),
    ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
    ...(input.ip !== undefined ? { ipAddress: input.ip } : {}),
  });
  if (decision.decision === 'block') throw new RiskBlockedError(decision.reason);
}

export async function startTopUp(input: StartMovementInput, deps: StartDeps): Promise<MoneySaga> {
  validateAmount(Number(input.amountCents));
  if (input.currency !== 'USD') {
    throw new AppError({ code: 'currency_unsupported', httpStatus: 422, message: 'USD only (X4)' });
  }
  const wallet = await walletAccountId(input.principal.userId);
  await gateAndResolve(input, 'topup', deps, { from: FUNDING_CLEARING, to: wallet });
  return start('topup', {
    initiatorId: input.principal.userId,
    sourceAccountId: FUNDING_CLEARING,
    destinationAccountId: wallet,
    fundingSourceId: input.fundingSourceId,
    amountCents: input.amountCents,
    holdAccountId: FUNDING_CLEARING,
  });
}

export async function startCashOut(input: StartMovementInput, deps: StartDeps): Promise<MoneySaga> {
  validateAmount(Number(input.amountCents));
  if (input.currency !== 'USD') {
    throw new AppError({ code: 'currency_unsupported', httpStatus: 422, message: 'USD only (X4)' });
  }
  const wallet = await walletAccountId(input.principal.userId);
  await gateAndResolve(input, 'withdrawal', deps, { from: wallet, to: PAYOUT_CLEARING });
  try {
    return await start('cashout', {
      initiatorId: input.principal.userId,
      sourceAccountId: wallet,
      destinationAccountId: PAYOUT_CLEARING,
      fundingSourceId: input.fundingSourceId,
      amountCents: input.amountCents,
      holdAccountId: wallet,
    });
  } catch (e) {
    // placeHold's availability assertion inside the transaction (C1): synchronous 422.
    const cause = (e as { cause?: unknown }).cause ?? e;
    if (cause instanceof InsufficientFundsError) throw cause;
    throw e;
  }
}

/** §6.8 — 07's payouts ride the identical machine: no consumer KYC, merchant source. */
export async function startPayoutSaga(input: StartPayoutInput): Promise<MoneySaga> {
  validateAmount(Number(input.amountCents));
  return start('merchant_payout', {
    initiatorId: input.actorId,
    sourceAccountId: input.merchantPayoutAccountId,
    destinationAccountId: PAYOUT_CLEARING,
    fundingSourceId: input.fundingSourceId,
    amountCents: input.amountCents,
    holdAccountId: input.merchantPayoutAccountId,
  });
}

export async function getSaga(sagaId: string): Promise<MoneySaga | null> {
  const { rows } = await query<SagaRow>(`SELECT * FROM money_sagas WHERE id = $1`, [sagaId]);
  return rows[0] !== undefined ? mapSaga(rows[0]) : null;
}

export async function getSagaForPrincipal(sagaId: string, p: Principal): Promise<MoneySaga | null> {
  const saga = await getSaga(sagaId);
  // 404 for both unknown and unowned: no saga-id oracle (§5.3).
  return saga !== null && saga.initiatorId === p.userId ? saga : null;
}

/**
 * Split 10 (§4.5 pin): the freeze snapshot. Everything in flight that touches this account
 * on either side, so the agent's first screen shows exactly what escaped and for how much.
 */
export async function listActiveSagasForAccount(
  tx: Tx,
  accountId: string,
): Promise<Array<{ sagaId: string; state: SagaStatus; amountCents: Money }>> {
  const { rows } = await tx.query<{ id: string; status: SagaStatus; amount_cents: string }>(
    `SELECT id, status, amount_cents::text AS amount_cents FROM money_sagas
      WHERE (source_account_id = $1 OR destination_account_id = $1)
        AND status NOT IN ('settled', 'failed', 'returned')`,
    [accountId],
  );
  return rows.map((r) => ({
    sagaId: r.id,
    state: r.status,
    amountCents: Number(r.amount_cents) as Money,
  }));
}
