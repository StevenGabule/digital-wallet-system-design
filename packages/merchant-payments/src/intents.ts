/**
 * Split 07 §6.2 — the payment intent machine. Confirm is two-phase (bind/validate, THEN
 * risk outside any transaction, THEN the money transaction) so the gate never runs inside
 * held row locks (06's call contract). Capture = releaseHold + postEntries in ONE
 * transaction for every capture; `settleHold` is called nowhere (§6.2's own rule).
 */
import { randomBytes } from 'node:crypto';
import type { Principal } from '@app/auth';
import { AppError, ConflictError, correlationId, newId, type Money } from '@app/core';
import { query, withTransaction } from '@app/db';
import type { Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import {
  assessWithDeadline,
  InsufficientFundsError,
  placeHold,
  postEntries,
  releaseHold,
  type RiskGate,
} from '@app/ledger';
import { requireKycApproved } from '@app/kyc';
import {
  HotQueueUnavailableError,
  postRouted,
  routeFor,
  type FinalizerArgs,
} from '@app/hot-accounts';
import { buildCaptureLegs, computeFeeSplit } from './fees.ts';
import { consumeCustomerToken } from './qr.ts';
import { getMerchantTx, type Merchant } from './merchants.ts';

export const FEE_REVENUE = 'acc_fee_revenue_usd';

export interface IntentRow {
  id: string;
  merchant_id: string;
  payer_user_id: string | null;
  payer_account_id: string | null;
  amount_cents: string;
  fee_bps: number;
  fee_fixed_cents: string;
  fee_cents: string | null;
  net_cents: string | null;
  capture_method: 'automatic' | 'manual';
  channel: string;
  state: string;
  failure_code: string | null;
  hold_id: string | null;
  ref_id: string | null;
  transaction_id: string | null;
  refunded_cents: string;
  client_secret: string;
  merchant_order_ref: string | null;
  statement_note: string | null;
  expires_at: Date;
  captured_at: Date | null;
  created_at: Date;
}

export interface IntentDeps {
  riskGate: RiskGate;
}

const INTENT_COLUMNS = '*';

export async function loadIntent(intentId: string): Promise<IntentRow | null> {
  const { rows } = await query<IntentRow>(`SELECT ${INTENT_COLUMNS} FROM payment_intents WHERE id = $1`, [intentId]);
  return rows[0] ?? null;
}

async function lockIntent(tx: Tx, intentId: string): Promise<IntentRow> {
  const { rows } = await tx.query<IntentRow>(
    `SELECT ${INTENT_COLUMNS} FROM payment_intents WHERE id = $1 FOR UPDATE`,
    [intentId],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new AppError({ code: 'intent_not_found', httpStatus: 404, message: 'no such payment intent' });
  }
  return row;
}

export interface CreateIntentInput {
  amountCents: number;
  captureMethod?: 'automatic' | 'manual';
  channel?: 'online' | 'qr_merchant_dynamic';
  merchantOrderRef?: string;
  statementNote?: string;
  payerHandle?: string;
  expiresInSeconds?: number;
}

export async function createIntent(merchant: Merchant, input: CreateIntentInput): Promise<IntentRow> {
  if (merchant.status !== 'active') {
    // §6.8: suspended is its own refusal — the merchant exists, payments are paused.
    throw new AppError({
      code: merchant.status === 'suspended' ? 'merchant_payments_suspended' : 'merchant_not_active',
      httpStatus: 403,
      message: 'this merchant cannot accept payments',
    });
  }
  // Surfaces the effective minimum BEFORE the payer taps Pay (§6.1).
  computeFeeSplit(input.amountCents, { bps: merchant.feeBps, fixedCents: merchant.feeFixedCents });

  // §6.2 row 2: create with payerHandle pre-binds the payer → requires_confirmation.
  let payer: { userId: string; accountId: string } | null = null;
  if (input.payerHandle !== undefined) {
    const { rows } = await query<{ id: string }>(`SELECT id FROM users WHERE handle = $1`, [input.payerHandle]);
    const userId = rows[0]?.id;
    if (userId === undefined) {
      throw new AppError({ code: 'payer_not_found', httpStatus: 422, message: 'no user with that handle' });
    }
    payer = { userId, accountId: await payerWallet(userId) };
  }

  const channel = input.channel ?? 'online';
  const ttl = Math.min(input.expiresInSeconds ?? (channel === 'qr_merchant_dynamic' ? 300 : 900), 86_400);
  const id = newId('pi');
  try {
    const { rows } = await query<IntentRow>(
      `INSERT INTO payment_intents
         (id, merchant_id, amount_cents, fee_bps, fee_fixed_cents, capture_method, channel,
          client_secret, merchant_order_ref, statement_note, payer_user_id, payer_account_id, state,
          expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now() + ($14 || ' seconds')::interval)
       RETURNING ${INTENT_COLUMNS}`,
      [
        id,
        merchant.id,
        input.amountCents,
        merchant.feeBps,
        merchant.feeFixedCents,
        input.captureMethod ?? 'automatic',
        channel,
        randomBytes(24).toString('base64url'),
        input.merchantOrderRef ?? null,
        input.statementNote ?? null,
        payer?.userId ?? null,
        payer?.accountId ?? null,
        payer !== null ? 'requires_confirmation' : 'requires_payer',
        String(ttl),
      ],
    );
    await withTransaction((tx) =>
      enqueueEvent(tx, {
        type: 'merchant.payment_intent.created',
        aggregateId: id,
        payload: { paymentIntentId: id, merchantId: merchant.id, amountCents: input.amountCents, channel },
      }),
    );
    return rows[0] as IntentRow;
  } catch (e) {
    if ((e as { constraint?: string }).constraint === 'pi_merchant_order_ref_idx') {
      throw new ConflictError('duplicate_order_ref', 'that merchantOrderRef already has an intent');
    }
    throw e;
  }
}

async function payerWallet(userId: string): Promise<string> {
  const { rows } = await query<{ id: string }>(
    `SELECT id FROM accounts WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = 'USD'`,
    [userId],
  );
  const id = rows[0]?.id;
  if (id === undefined) {
    throw new AppError({ code: 'kyc_required', httpStatus: 403, message: 'no wallet for this payer' });
  }
  return id;
}

/** The §6.2 capture posting: 2–3 legs + header + event, on the caller's tx. */
export async function captureOnTx(
  tx: Tx,
  intent: IntentRow,
  amountCents: number,
): Promise<{ refId: string; transactionId: string; feeCents: number; netCents: number; legCount: number }> {
  const split = computeFeeSplit(amountCents, {
    bps: intent.fee_bps,
    fixedCents: Number(intent.fee_fixed_cents),
  });
  const merchant = await getMerchantTx(tx, intent.merchant_id);
  if (merchant?.payoutAccountId == null) throw new Error('active merchant without a payout account');

  if (intent.hold_id !== null) {
    // One code path for ALL captures: release + post, same tx. The payer's row stays locked
    // under SERIALIZABLE for the whole transaction, so the freed cent is visible to nobody.
    await releaseHold(tx, intent.hold_id, 'captured');
  }
  const refId = newId('ref');
  await postEntries(tx, {
    refId,
    legs: buildCaptureLegs({
      payerAccountId: intent.payer_account_id as string,
      merchantPayoutAccountId: merchant.payoutAccountId,
      feeRevenueAccountId: FEE_REVENUE,
      split,
    }).map((l) => ({ ...l, amountCents: l.amountCents as Money })),
  });
  const transactionId = intent.transaction_id ?? newId('txn');
  await tx.query(
    `INSERT INTO transactions (id, type, status, initiator_id, counterparty_id, amount_cents, currency, ref_id, note)
     VALUES ($1, 'merchant_payment', 'completed', $2, $3, $4, 'USD', $5, $6)`,
    [transactionId, intent.payer_user_id, intent.merchant_id, split.amountCents, refId, intent.statement_note ?? null],
  );
  await tx.query(
    `UPDATE payment_intents
        SET state = 'captured', fee_cents = $2, net_cents = $3, ref_id = $4, transaction_id = $5,
            amount_cents = $6, captured_at = now(), updated_at = now()
      WHERE id = $1`,
    [intent.id, split.feeCents, split.netCents, refId, transactionId, split.amountCents],
  );
  const legCount = split.feeCents > 0 ? 3 : 2;
  await enqueueEvent(tx, {
    type: 'merchant.payment.captured',
    aggregateId: intent.id,
    payload: {
      paymentIntentId: intent.id,
      refId,
      transactionId,
      merchantId: intent.merchant_id,
      payerUserId: intent.payer_user_id,
      // Split 09 (its plan D4): the notifier is ledger-blind — subjects ride the event.
      merchantOwnerUserId: merchant.ownerUserId,
      amountCents: split.amountCents,
      feeCents: split.feeCents,
      netCents: split.netCents,
      legCount,
    },
  });
  return { refId, transactionId, feeCents: split.feeCents, netCents: split.netCents, legCount };
}

export interface ConfirmInput {
  payerUserId: string;
  clientSecret?: string;
  /** Set when a merchant confirms with a customer-presented token; consumed in phase 3. */
  cpmJti?: string;
  deviceId?: string;
  ip?: string;
  idempotencyKey?: string;
}

/** §6.2 confirm — bind → risk (outside any tx) → hold or capture. */
export async function confirmIntent(
  intentId: string,
  input: ConfirmInput,
  deps: IntentDeps,
): Promise<IntentRow> {
  // Phase 1 — validate and bind, own transaction.
  const bound = await withTransaction(
    async (tx) => {
      const intent = await lockIntent(tx, intentId);
      if (intent.state === 'captured' || intent.state === 'requires_capture') return intent; // replay
      if (!['requires_payer', 'requires_confirmation'].includes(intent.state)) {
        throw new ConflictError('intent_not_confirmable', 'this intent cannot be confirmed');
      }
      if (intent.expires_at.getTime() < Date.now()) {
        throw new AppError({ code: 'intent_expired', httpStatus: 410, message: 'this intent has expired' });
      }
      const merchant = await getMerchantTx(tx, intent.merchant_id);
      if (merchant?.ownerUserId === input.payerUserId) {
        throw new AppError({ code: 'payer_is_merchant_owner', httpStatus: 422, message: 'a merchant cannot pay itself' });
      }
      if (intent.payer_user_id !== null && intent.payer_user_id !== input.payerUserId) {
        // Pre-bound via payerHandle: only that payer may confirm.
        throw new AppError({ code: 'not_a_party', httpStatus: 403, message: 'this intent is bound to another payer' });
      }
      await requireKycApproved(input.payerUserId, { tx });
      const walletId = await payerWallet(input.payerUserId);
      await tx.query(
        `UPDATE payment_intents SET payer_user_id = $2, payer_account_id = $3,
                state = 'requires_confirmation', updated_at = now()
          WHERE id = $1`,
        [intentId, input.payerUserId, walletId],
      );
      return { ...intent, payer_user_id: input.payerUserId, payer_account_id: walletId, state: 'requires_confirmation' };
    },
    { isolation: 'serializable' },
  );
  if (bound.state === 'captured' || bound.state === 'requires_capture') return bound;

  // Phase 2 — the risk gate, OUTSIDE any transaction (06's contract).
  const decision = await assessWithDeadline(deps.riskGate, {
    action: 'merchant_payment',
    principal: { userId: input.payerUserId, scopes: [] },
    fromAccountId: bound.payer_account_id as string,
    toAccountId: bound.merchant_id,
    amountCents: Number(bound.amount_cents) as Money,
    currency: 'USD',
    idempotencyKey: input.idempotencyKey ?? '',
    correlationId: correlationId(),
    occurredAt: new Date(),
    ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
    ...(input.ip !== undefined ? { ipAddress: input.ip } : {}),
  });

  // Phase 3 — the money, re-checked under the lock. A block COMMITS the failed marking
  // and throws only after (04's outcome-object lesson: a throw inside rolls it back).
  const outcome = await withTransaction(
    async (tx): Promise<IntentRow | { blockedAs: string }> => {
      const intent = await lockIntent(tx, intentId);
      if (intent.state === 'captured' || intent.state === 'requires_capture') return intent;
      if (intent.state !== 'requires_confirmation') {
        throw new ConflictError('intent_not_confirmable', 'this intent cannot be confirmed');
      }

      if (decision.decision === 'block') {
        const code = decision.reason ?? 'risk_blocked';
        await tx.query(
          `UPDATE payment_intents SET state = 'failed', failure_code = $2, updated_at = now() WHERE id = $1`,
          [intentId, code],
        );
        await enqueueEvent(tx, {
          type: 'merchant.payment.failed',
          aggregateId: intentId,
          payload: { paymentIntentId: intentId, failureCode: code },
        });
        return { blockedAs: code };
      }

      if (input.cpmJti !== undefined) {
        // §6.4: single use is THIS conditional update, inside the money transaction.
        const token = await consumeCustomerToken(tx, input.cpmJti, intent.id);
        if (Number(intent.amount_cents) > token.maxAmountCents) {
          throw new AppError({ code: 'amount_exceeds_token_max', httpStatus: 422, message: 'amount exceeds the token ceiling' });
        }
      }

      if (intent.capture_method === 'manual') {
        const hold = await placeHold(tx, {
          accountId: intent.payer_account_id as string,
          amountCents: Number(intent.amount_cents) as Money,
          sagaId: intent.id, // the intent IS the causal owner of this hold
          expiresAt: new Date(intent.expires_at.getTime() + 60_000),
        });
        await tx.query(
          `UPDATE payment_intents SET state = 'requires_capture', hold_id = $2, updated_at = now() WHERE id = $1`,
          [intentId, hold.id],
        );
        await enqueueEvent(tx, {
          type: 'merchant.payment_intent.confirmed',
          aggregateId: intentId,
          payload: { paymentIntentId: intentId, payerUserId: intent.payer_user_id, holdId: hold.id },
        });
        return { ...intent, state: 'requires_capture', hold_id: hold.id };
      }

      await enqueueEvent(tx, {
        type: 'merchant.payment_intent.confirmed',
        aggregateId: intentId,
        payload: { paymentIntentId: intentId, payerUserId: intent.payer_user_id, holdId: null },
      });
      await captureOnTx(tx, intent, Number(intent.amount_cents));
      return (await lockIntent(tx, intentId));
    },
    { isolation: 'serializable' },
  );
  if ('blockedAs' in outcome) {
    throw new AppError({ code: outcome.blockedAs, httpStatus: 403, message: 'this payment was declined' });
  }
  return outcome;
}

export async function captureIntent(
  merchant: Merchant,
  intentId: string,
  amountCents?: number,
): Promise<IntentRow> {
  return withTransaction(
    async (tx) => {
      const intent = await lockIntent(tx, intentId);
      if (intent.merchant_id !== merchant.id) {
        throw new AppError({ code: 'intent_not_found', httpStatus: 404, message: 'no such payment intent' });
      }
      if (intent.state === 'captured') return intent; // replay: the existing capture, no second posting
      if (intent.state !== 'requires_capture') {
        throw new ConflictError('intent_not_capturable', 'this intent cannot be captured');
      }
      if (intent.expires_at.getTime() < Date.now()) {
        throw new AppError({ code: 'intent_expired', httpStatus: 410, message: 'this intent has expired' });
      }
      const amount = amountCents ?? Number(intent.amount_cents);
      if (amount > Number(intent.amount_cents)) {
        throw new AppError({ code: 'capture_exceeds_authorized', httpStatus: 422, message: 'capture exceeds the authorized amount' });
      }
      await captureOnTx(tx, intent, amount);
      return (await lockIntent(tx, intentId));
    },
    { isolation: 'serializable' },
  );
}

export async function cancelIntent(merchant: Merchant, intentId: string, reason: string): Promise<IntentRow> {
  return withTransaction(
    async (tx) => {
      const intent = await lockIntent(tx, intentId);
      if (intent.merchant_id !== merchant.id) {
        throw new AppError({ code: 'intent_not_found', httpStatus: 404, message: 'no such payment intent' });
      }
      if (!['requires_payer', 'requires_confirmation', 'requires_capture'].includes(intent.state)) {
        throw new ConflictError('intent_not_cancelable', 'this intent cannot be canceled');
      }
      if (intent.hold_id !== null) await releaseHold(tx, intent.hold_id, 'canceled');
      await tx.query(
        `UPDATE payment_intents SET state = 'canceled', failure_code = $2, updated_at = now() WHERE id = $1`,
        [intentId, reason],
      );
      await enqueueEvent(tx, {
        type: 'merchant.payment_intent.canceled',
        aggregateId: intentId,
        payload: { paymentIntentId: intentId, reason },
      });
      return { ...intent, state: 'canceled' };
    },
    { isolation: 'serializable' },
  );
}

// ── §5.3 one-shot in-store payment ────────────────────────────────────────────────────────

export interface OneShotInput {
  merchant: Merchant; // already requireActive'd by the caller
  payerUserId: string;
  amountCents: number;
  channel: 'qr_merchant_static' | 'qr_customer' | 'online';
  /** Present for the merchant-scans-customer shape; consumed inside the money tx. */
  cpmJti?: string;
  note?: string;
  deviceId?: string;
  ip?: string;
  idempotencyKey?: string;
}

/**
 * Create + confirm + automatic capture, ONE transaction, one idempotency key. Risk runs
 * BEFORE the transaction (06's contract) — on a block no intent row exists at all, which
 * is fine: there is no partially-completed in-store payment (§5.3).
 */
/** Split 12 §5 — the ONE new outcome `POST /v1/payments` gains for a hot merchant. */
export interface QueuedCaptureAccepted {
  status: 'queued';
  hotWriteId: string;
  paymentIntentId: string;
  transferId: string;
  refId: string;
  pollUrl: string;
  acceptedAt: string;
}

export async function oneShotCharge(
  input: OneShotInput,
  deps: IntentDeps,
): Promise<IntentRow | QueuedCaptureAccepted> {
  const { merchant } = input;
  if (merchant.ownerUserId === input.payerUserId) {
    throw new AppError({ code: 'payer_is_merchant_owner', httpStatus: 422, message: 'a merchant cannot pay itself' });
  }
  computeFeeSplit(input.amountCents, { bps: merchant.feeBps, fixedCents: merchant.feeFixedCents });
  const walletId = await payerWallet(input.payerUserId);

  const decision = await assessWithDeadline(deps.riskGate, {
    action: 'merchant_payment',
    principal: { userId: input.payerUserId, scopes: [] }, // §6.4: risk assesses the PAYER
    fromAccountId: walletId,
    toAccountId: merchant.id,
    amountCents: input.amountCents as Money,
    currency: 'USD',
    idempotencyKey: input.idempotencyKey ?? '',
    correlationId: correlationId(),
    occurredAt: new Date(),
    ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
    ...(input.ip !== undefined ? { ipAddress: input.ip } : {}),
  });
  if (decision.decision === 'block') {
    throw new AppError({ code: decision.reason ?? 'risk_blocked', httpStatus: 403, message: 'this payment was declined' });
  }

  // ── Split 12 §6.2/§6.9: the capture call site. Routed only for the holdless one-shot
  // WITHOUT a customer token — a cpm consume is in-transaction conditional work that is not
  // declarable as data (12's plan D6), so that path stays direct and pays 02's contention.
  if (input.cpmJti === undefined && routeFor([walletId, merchant.payoutAccountId ?? '']) !== null) {
    return oneShotChargeQueued(input, walletId, merchant);
  }

  const id = newId('pi');
  return withTransaction(
    async (tx) => {
      await requireKycApproved(input.payerUserId, { tx });
      const { rows } = await tx.query<IntentRow>(
        `INSERT INTO payment_intents
           (id, merchant_id, amount_cents, fee_bps, fee_fixed_cents, capture_method, channel,
            client_secret, statement_note, payer_user_id, payer_account_id, state, expires_at)
         VALUES ($1, $2, $3, $4, $5, 'automatic', $6, $7, $8, $9, $10, 'requires_confirmation',
                 now() + interval '60 seconds')
         RETURNING ${INTENT_COLUMNS}`,
        [
          id, merchant.id, input.amountCents, merchant.feeBps, merchant.feeFixedCents,
          input.channel, randomBytes(24).toString('base64url'), input.note ?? null,
          input.payerUserId, walletId,
        ],
      );
      const intent = rows[0] as IntentRow;
      if (input.cpmJti !== undefined) {
        const token = await consumeCustomerToken(tx, input.cpmJti, id);
        if (input.amountCents > token.maxAmountCents) {
          throw new AppError({ code: 'amount_exceeds_token_max', httpStatus: 422, message: 'amount exceeds the token ceiling' });
        }
        if (token.userId !== input.payerUserId) throw new Error('cpm token/payer mismatch'); // caller resolved both
      }
      await captureOnTx(tx, intent, input.amountCents);
      return (await lockIntent(tx, id));
    },
    { isolation: 'serializable' },
  );
}

/** The expiry sweeper (§6.2). Idempotent, re-runnable; releases manual-capture holds. */
export async function expireStale(limit = 100): Promise<{ expired: number; holdsReleased: number }> {
  const { rows } = await query<{ id: string }>(
    `SELECT id FROM payment_intents
      WHERE expires_at < now()
        AND state IN ('requires_payer','requires_confirmation','requires_capture')
      LIMIT $1`,
    [limit],
  );
  let expired = 0;
  let holdsReleased = 0;
  for (const { id } of rows) {
    await withTransaction(
      async (tx) => {
        const intent = await lockIntent(tx, id);
        if (!['requires_payer', 'requires_confirmation', 'requires_capture'].includes(intent.state)) return;
        if (intent.expires_at.getTime() >= Date.now()) return;
        if (intent.hold_id !== null) {
          await releaseHold(tx, intent.hold_id, 'expired');
          holdsReleased += 1;
        }
        await tx.query(
          `UPDATE payment_intents SET state = 'expired', updated_at = now() WHERE id = $1`,
          [id],
        );
        await enqueueEvent(tx, {
          type: 'merchant.payment_intent.expired',
          aggregateId: id,
          payload: { paymentIntentId: id, reason: 'expired' },
        });
        expired += 1;
      },
      { isolation: 'serializable' },
    );
  }
  // QR tokens sweep rides along.
  await query(`UPDATE wallet_qr_tokens SET state = 'expired' WHERE state = 'active' AND expires_at < now()`);
  return { expired, holdsReleased };
}

export { InsufficientFundsError };

// ── Split 12 — the queued capture (07 §6.9's seam, 12's plan D6) ──────────────────────────

/**
 * The viral-merchant shape: payer cold, merchant payout account hot. The intent is parked at
 * `processing` in the accept transaction; the consumer posts the identical capture legs and
 * `finalizeQueuedCapture` flips the intent INSIDE the posting transaction, driven only by
 * the declared event payload — data, never a closure.
 */
async function oneShotChargeQueued(
  input: OneShotInput,
  walletId: string,
  merchant: Merchant,
): Promise<IntentRow | QueuedCaptureAccepted> {
  if (merchant.payoutAccountId == null) throw new Error('active merchant without a payout account');
  const payoutAccountId = merchant.payoutAccountId;
  const split = computeFeeSplit(input.amountCents, {
    bps: merchant.feeBps,
    fixedCents: merchant.feeFixedCents,
  });
  const id = newId('pi');
  const refId = newId('ref');
  const transactionId = newId('txn');
  const acceptedAt = new Date().toISOString();

  await withTransaction(
    async (tx) => {
      await requireKycApproved(input.payerUserId, { tx });
      await tx.query(
        `INSERT INTO payment_intents
           (id, merchant_id, amount_cents, fee_bps, fee_fixed_cents, capture_method, channel,
            client_secret, statement_note, payer_user_id, payer_account_id, state, expires_at)
         VALUES ($1, $2, $3, $4, $5, 'automatic', $6, $7, $8, $9, $10, 'processing',
                 now() + interval '60 seconds')`,
        [
          id, merchant.id, input.amountCents, merchant.feeBps, merchant.feeFixedCents,
          input.channel, randomBytes(24).toString('base64url'), input.note ?? null,
          input.payerUserId, walletId,
        ],
      );
    },
    { isolation: 'serializable' },
  );

  const legCount = split.feeCents > 0 ? 3 : 2;
  let routed;
  try {
    routed = await postRouted({
      refId,
      legs: buildCaptureLegs({
        payerAccountId: walletId,
        merchantPayoutAccountId: payoutAccountId,
        feeRevenueAccountId: FEE_REVENUE,
        split,
      }).map((l) => ({ ...l, amountCents: l.amountCents as Money })),
      header: {
        transactionId,
        type: 'merchant_payment',
        initiatorId: input.payerUserId,
        counterpartyId: merchant.id,
        amountCents: split.amountCents as Money,
        currency: 'USD',
        note: input.note ?? null,
      },
      events: [
        {
          type: 'merchant.payment.captured',
          aggregateId: id,
          payload: {
            paymentIntentId: id,
            refId,
            transactionId,
            merchantId: merchant.id,
            payerUserId: input.payerUserId,
            merchantOwnerUserId: merchant.ownerUserId,
            amountCents: split.amountCents,
            feeCents: split.feeCents,
            netCents: split.netCents,
            legCount,
          },
        },
      ],
      principalId: input.payerUserId,
      kind: 'merchant_capture',
    });
  } catch (e) {
    if (e instanceof HotQueueUnavailableError) {
      // Nothing was accepted; the parked intent must not read as in-flight forever.
      await withTransaction((tx) =>
        tx.query(
          `UPDATE payment_intents SET state = 'failed', failure_code = 'hot_queue_unavailable',
                  updated_at = now() WHERE id = $1 AND state = 'processing'`,
          [id],
        ),
      ).catch(() => undefined);
    }
    throw e;
  }

  if (routed.outcome === 'queued') {
    return {
      status: 'queued',
      hotWriteId: routed.hotWriteId,
      paymentIntentId: id,
      transferId: transactionId,
      refId,
      pollUrl: `/v1/hot-writes/${routed.hotWriteId}`,
      acceptedAt,
    };
  }
  // The snapshot flipped cold inside postRouted: the capture posted directly and the
  // finalizer already flipped the intent — return the ordinary 07 response.
  const { rows } = await query<IntentRow>(`SELECT ${INTENT_COLUMNS} FROM payment_intents WHERE id = $1`, [id]);
  return rows[0] as IntentRow;
}

/**
 * Registered by the CONSUMER's (and API's) composition root as the 'merchant_capture'
 * finalizer. Runs inside the posting transaction, fed only by the stored posting data.
 */
export async function finalizeQueuedCapture(tx: Tx, args: FinalizerArgs): Promise<void> {
  const captured = args.posting.events.find((e) => e.type === 'merchant.payment.captured');
  if (captured === undefined) return;
  const p = captured.payload as {
    paymentIntentId: string;
    feeCents: number;
    netCents: number;
    amountCents: number;
  };
  if (args.outcome === 'posted') {
    await tx.query(
      `UPDATE payment_intents
          SET state = 'captured', fee_cents = $2, net_cents = $3, ref_id = $4,
              transaction_id = $5, captured_at = now(), updated_at = now()
        WHERE id = $1 AND state = 'processing'`,
      [p.paymentIntentId, p.feeCents, p.netCents, args.refId, args.transactionId],
    );
  } else {
    await tx.query(
      `UPDATE payment_intents
          SET state = 'failed', failure_code = $2, updated_at = now()
        WHERE id = $1 AND state = 'processing'`,
      [p.paymentIntentId, args.failureCode ?? 'hot_write_failed'],
    );
  }
}
