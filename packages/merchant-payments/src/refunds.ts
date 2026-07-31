/**
 * Split 07 §6.5/§6.6 under plan D1 (R3 binds): a refund is a reversing entry set with
 * `reverses_ref_id`, cumulative-rounded fees — and when the payout already swept the funds,
 * the merchant leg is capped at the account's available balance with the SHORTFALL routed
 * to `suspense` as a receivable. `merchant_payout` never goes negative; payouts block until
 * ops clears the receivable (10's queue).
 */
import { AppError, ConflictError, newId, type Money } from '@app/core';
import { withTransaction, type Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { postEntries } from '@app/ledger';
import { computeRefundSplit } from './fees.ts';
import { FEE_REVENUE, type IntentRow } from './intents.ts';
import { getMerchantTx } from './merchants.ts';

const SUSPENSE = 'acc_suspense_usd';

export interface Refund {
  id: string;
  paymentIntentId: string;
  amountCents: number;
  feeCents: number;
  netCents: number;
  shortfallCents: number;
  refId: string;
  reversesRefId: string;
  transactionId: string;
  merchantPayoutBalanceCents: number;
  replayed: boolean;
}

export async function postRefund(input: {
  paymentIntentId: string;
  merchantRefundRef: string;
  amountCents?: number;
  reason: 'requested_by_customer' | 'duplicate' | 'fraudulent' | 'ops_correction';
  initiatedBy: 'merchant' | 'support';
  actorId: string;
}): Promise<Refund> {
  return withTransaction(
    async (tx) => {
      const { rows: intents } = await tx.query<IntentRow>(
        `SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE`,
        [input.paymentIntentId],
      );
      const intent = intents[0];
      if (intent === undefined) {
        throw new AppError({ code: 'payment_not_found', httpStatus: 404, message: 'no such payment' });
      }
      if (intent.state !== 'captured') {
        throw new ConflictError('payment_not_captured', 'only a captured payment can be refunded');
      }

      // Durable dedupe (§6.3's strongest layer): the same ref returns the ORIGINAL refund.
      const { rows: existing } = await tx.query<{
        id: string; amount_cents: string; fee_cents: string; net_cents: string;
        shortfall_cents: string; ref_id: string; reverses_ref_id: string; transaction_id: string;
      }>(
        `SELECT id, amount_cents::text AS amount_cents, fee_cents::text AS fee_cents,
                net_cents::text AS net_cents, shortfall_cents::text AS shortfall_cents,
                ref_id, reverses_ref_id, transaction_id
           FROM refunds WHERE payment_intent_id = $1 AND merchant_refund_ref = $2`,
        [input.paymentIntentId, input.merchantRefundRef],
      );
      if (existing[0] !== undefined) {
        const balance = await merchantBalance(tx, intent.merchant_id);
        return {
          id: existing[0].id,
          paymentIntentId: input.paymentIntentId,
          amountCents: Number(existing[0].amount_cents),
          feeCents: Number(existing[0].fee_cents),
          netCents: Number(existing[0].net_cents),
          shortfallCents: Number(existing[0].shortfall_cents),
          refId: existing[0].ref_id,
          reversesRefId: existing[0].reverses_ref_id,
          transactionId: existing[0].transaction_id,
          merchantPayoutBalanceCents: balance,
          replayed: true,
        };
      }

      const remaining = Number(intent.amount_cents) - Number(intent.refunded_cents);
      const amount = input.amountCents ?? remaining;
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw new AppError({ code: 'refund_amount_invalid', httpStatus: 422, message: 'refund amount must be a positive integer' });
      }
      if (amount > remaining) {
        throw new AppError({ code: 'refund_exceeds_remaining', httpStatus: 422, message: 'refund exceeds the remaining refundable amount' });
      }

      // Cumulative rounding across the refund sequence (§6.5).
      const { rows: prior } = await tx.query<{ fees: string }>(
        `SELECT coalesce(sum(fee_cents), 0)::text AS fees FROM refunds WHERE payment_intent_id = $1`,
        [input.paymentIntentId],
      );
      const split = computeRefundSplit({
        originalAmountCents: Number(intent.amount_cents),
        originalFeeCents: Number(intent.fee_cents),
        alreadyRefundedCents: Number(intent.refunded_cents),
        alreadyRefundedFeeCents: Number(prior[0]?.fees ?? 0),
        refundAmountCents: amount,
      });

      // D1 (R3): the merchant leg is capped at available; the shortfall is suspense's.
      const merchant = await getMerchantTx(tx, intent.merchant_id);
      if (merchant?.payoutAccountId == null) throw new Error('captured intent without a merchant payout account');
      const { rows: acct } = await tx.query<{ balance_cents: string; pending_cents: string }>(
        `SELECT balance_cents::text AS balance_cents, pending_cents::text AS pending_cents
           FROM accounts WHERE id = $1 FOR UPDATE`,
        [merchant.payoutAccountId],
      );
      const balance = BigInt(acct[0]?.balance_cents ?? '0');
      const pending = BigInt(acct[0]?.pending_cents ?? '0');
      const available = balance + (pending < 0n ? pending : 0n);
      const net = BigInt(split.netCents);
      const fromMerchant = available >= net ? net : available > 0n ? available : 0n;
      const shortfall = Number(net - fromMerchant);

      const refId = newId('ref');
      const legs = [
        { accountId: intent.payer_account_id as string, direction: 'credit' as const, amountCents: amount as Money },
        ...(fromMerchant > 0n
          ? [{ accountId: merchant.payoutAccountId, direction: 'debit' as const, amountCents: Number(fromMerchant) as Money }]
          : []),
        ...(shortfall > 0
          ? [{ accountId: SUSPENSE, direction: 'debit' as const, amountCents: shortfall as Money }]
          : []),
        ...(split.feeCents > 0
          ? [{ accountId: FEE_REVENUE, direction: 'debit' as const, amountCents: split.feeCents as Money }]
          : []),
      ];
      await postEntries(tx, { refId, legs, reversesRefId: intent.ref_id as string });

      const refundId = newId('rfd');
      const transactionId = newId('txn');
      await tx.query(
        `INSERT INTO transactions (id, type, status, initiator_id, counterparty_id, amount_cents, currency, ref_id)
         VALUES ($1, 'refund', 'completed', $2, $3, $4, 'USD', $5)`,
        [transactionId, input.actorId, intent.payer_user_id, amount, refId],
      );
      await tx.query(
        `INSERT INTO refunds (id, payment_intent_id, merchant_id, merchant_refund_ref,
           amount_cents, fee_cents, net_cents, shortfall_cents, reason, initiated_by, actor_id,
           ref_id, reverses_ref_id, transaction_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          refundId, input.paymentIntentId, intent.merchant_id, input.merchantRefundRef,
          amount, split.feeCents, split.netCents, shortfall, input.reason, input.initiatedBy,
          input.actorId, refId, intent.ref_id, transactionId,
        ],
      );
      await tx.query(
        `UPDATE payment_intents SET refunded_cents = refunded_cents + $2, updated_at = now() WHERE id = $1`,
        [input.paymentIntentId, amount],
      );

      if (shortfall > 0) {
        // The receivable blocks payouts until 10's ops clears it (plan D1).
        await tx.query(
          `UPDATE merchants SET payout_blocked_reason = coalesce(payout_blocked_reason, 'refund_shortfall'),
                  updated_at = now()
            WHERE id = $1`,
          [intent.merchant_id],
        );
        await enqueueEvent(tx, {
          type: 'merchant.payout.blocked',
          aggregateId: intent.merchant_id,
          payload: { merchantId: intent.merchant_id, reason: 'refund_shortfall', shortfallCents: shortfall },
        });
      }
      await enqueueEvent(tx, {
        type: 'merchant.refund.created',
        aggregateId: refundId,
        payload: {
          refundId,
          paymentIntentId: input.paymentIntentId,
          refId,
          reversesRefId: intent.ref_id,
          // Split 09 (its plan D4): the refunded payer is the notification subject.
          payerUserId: intent.payer_user_id,
          transactionId,
          amountCents: amount,
          feeCents: split.feeCents,
          netCents: split.netCents,
          shortfallCents: shortfall,
        },
      });

      const finalBalance = await merchantBalance(tx, intent.merchant_id);
      return {
        id: refundId,
        paymentIntentId: input.paymentIntentId,
        amountCents: amount,
        feeCents: split.feeCents,
        netCents: split.netCents,
        shortfallCents: shortfall,
        refId,
        reversesRefId: intent.ref_id as string,
        transactionId,
        merchantPayoutBalanceCents: finalBalance,
        replayed: false,
      };
    },
    { isolation: 'serializable' },
  );
}

async function merchantBalance(tx: Pick<Tx, 'query'>, merchantId: string): Promise<number> {
  const { rows } = await tx.query<{ balance_cents: string }>(
    `SELECT a.balance_cents::text AS balance_cents
       FROM merchants m JOIN accounts a ON a.id = m.payout_account_id
      WHERE m.id = $1`,
    [merchantId],
  );
  return Number(rows[0]?.balance_cents ?? 0);
}
