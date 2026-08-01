/** Split 07 §5 — the HTTP surface. Money POSTs ride 01's idempotent(). */
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { requireAuth, requireScopes, type Principal } from '@app/auth';
import { AppError, ForbiddenError, ValidationError } from '@app/core';
import { query } from '@app/db';
import { idempotent } from '@app/idempotency';
import { panGuard } from '@app/rails';
import { getBalance } from '@app/ledger';
import type { KycDeps } from '@app/kyc';
import {
  createMerchant,
  getMerchant,
  merchantByOwner,
  requireActive,
  requireOwnedMerchant,
  submitMerchantKyb,
  type CreateMerchantInput,
  type KybSubmissionInput,
} from './merchants.ts';
import {
  cancelIntent,
  captureIntent,
  confirmIntent,
  createIntent,
  loadIntent,
  oneShotCharge,
  type CreateIntentInput,
  type IntentDeps,
  type IntentRow,
  type QueuedCaptureAccepted,
} from './intents.ts';
import { mintCustomerToken, mintMerchantStatic, newQrTokenId, verifyQr } from './qr.ts';
import { postRefund } from './refunds.ts';

export interface MerchantRoutesDeps extends IntentDeps {
  kyc: KycDeps;
}

function assertBody(body: unknown): asserts body is Record<string, unknown> {
  if (typeof body !== 'object' || body === null) throw new ValidationError('a JSON body is required');
}

async function payerAvailable(userId: string | null): Promise<number> {
  if (userId === null) return 0;
  const { rows } = await query<{ id: string }>(
    `SELECT id FROM accounts WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = 'USD'`,
    [userId],
  );
  if (rows[0] === undefined) return 0;
  return Number((await getBalance(rows[0].id)).availableCents);
}

function intentView(intent: IntentRow): Record<string, unknown> {
  return {
    paymentIntentId: intent.id,
    state: intent.state,
    amountCents: Number(intent.amount_cents),
    feeCents: intent.fee_cents !== null ? Number(intent.fee_cents) : null,
    netCents: intent.net_cents !== null ? Number(intent.net_cents) : null,
    captureMethod: intent.capture_method,
    channel: intent.channel,
    failureCode: intent.failure_code,
    refId: intent.ref_id,
    transactionId: intent.transaction_id,
    refundedCents: Number(intent.refunded_cents),
    expiresAt: intent.expires_at.toISOString(),
    capturedAt: intent.captured_at?.toISOString() ?? null,
    createdAt: intent.created_at.toISOString(),
  };
}

export function merchantPaymentRoutes(deps: MerchantRoutesDeps): FastifyPluginAsync {
  return async (fastify) => {
    // ── §5.1 onboarding ───────────────────────────────────────────────────────────────────
    fastify.post(
      '/v1/merchants',
      { preHandler: [requireScopes('merchant:write'), panGuard(), idempotent()] },
      async (request, reply) => {
        const p = requireAuth(request);
        const body = request.body as CreateMerchantInput;
        assertBody(body);
        const merchant = await createMerchant(p, body);
        return reply.status(201).send({ merchantId: merchant.id, status: merchant.status });
      },
    );

    fastify.post(
      '/v1/merchants/:id/kyb',
      { preHandler: [requireScopes('merchant:write'), panGuard(), idempotent()] },
      async (request, reply) => {
        const p = requireAuth(request);
        const { id } = request.params as { id: string };
        const body = request.body as KybSubmissionInput;
        assertBody(body);
        const merchant = await submitMerchantKyb(p, id, body, deps.kyc);
        return reply.status(202).send({ submissionId: merchant.id, status: merchant.status });
      },
    );

    fastify.get('/v1/merchants/:id', { preHandler: requireScopes('merchant:write') }, async (request) => {
      const p = requireAuth(request);
      const merchant = await requireOwnedMerchant(p, (request.params as { id: string }).id);
      return {
        id: merchant.id,
        displayName: merchant.displayName,
        status: merchant.status,
        statusReason: merchant.statusReason,
        feeBps: merchant.feeBps,
        feeFixedCents: merchant.feeFixedCents,
        payoutSchedule: merchant.payoutSchedule,
        minPayoutCents: merchant.minPayoutCents,
        payoutBlockedReason: merchant.payoutBlockedReason,
      };
    });

    fastify.post('/v1/merchants/:id/qr', { preHandler: requireScopes('merchant:write') }, async (request) => {
      const p = requireAuth(request);
      const merchant = await requireOwnedMerchant(p, (request.params as { id: string }).id);
      if (merchant.status !== 'active') {
        throw new AppError({ code: 'merchant_not_active', httpStatus: 403, message: 'this merchant cannot accept payments' });
      }
      const body = (request.body ?? {}) as { amountCents?: number };
      return { token: mintMerchantStatic(merchant.id, body.amountCents), type: 'mps' };
    });

    // ── §5.2 payment intents ──────────────────────────────────────────────────────────────
    fastify.post(
      '/v1/payment-intents',
      { preHandler: [requireScopes('merchant:write'), panGuard(), idempotent()] },
      async (request, reply) => {
        const p = requireAuth(request);
        const body = request.body as CreateIntentInput & { currency?: string };
        assertBody(body);
        if (body.currency !== undefined && body.currency !== 'USD') {
          throw new AppError({ code: 'unsupported_currency', httpStatus: 422, message: 'only USD is supported' });
        }
        const merchant = await merchantByOwner(p);
        const intent = await createIntent(merchant, body);
        return reply.status(201).send({
          paymentIntentId: intent.id,
          state: intent.state,
          amountCents: Number(intent.amount_cents),
          expiresAt: intent.expires_at.toISOString(),
          clientSecret: intent.client_secret, // returned only at create (§5.2)
        });
      },
    );

    fastify.post(
      '/v1/payment-intents/:id/confirm',
      { preHandler: [requireAuth0, idempotent()] },
      async (request, reply) => {
        const p = requireAuth(request);
        const { id } = request.params as { id: string };
        const body = (request.body ?? {}) as { customerToken?: string; clientSecret?: string };
        const idem = request.headers['idempotency-key'];

        // Two personas: the payer confirms their own scan; a merchant confirms with a
        // customer-presented token, and the PAYER comes from the token row (§6.4).
        let payerUserId: string;
        let cpmJti: string | undefined;
        if (body.customerToken !== undefined) {
          requireScope(p, 'merchant:write');
          const payload = verifyQr(body.customerToken);
          if (payload.t !== 'cpm') {
            throw new AppError({ code: 'qr_malformed', httpStatus: 400, message: 'not a customer token' });
          }
          cpmJti = payload.jti;
          payerUserId = await tokenOwner(payload.jti);
        } else {
          requireScope(p, 'wallet:write');
          payerUserId = p.userId;
        }

        const intent = await confirmIntent(
          id,
          {
            payerUserId,
            ...(cpmJti !== undefined ? { cpmJti } : {}),
            ...(body.clientSecret !== undefined ? { clientSecret: body.clientSecret } : {}),
            ...(typeof idem === 'string' ? { idempotencyKey: idem } : {}),
            ip: request.ip,
          },
          deps,
        );
        return reply.send({
          paymentIntentId: intent.id,
          state: intent.state,
          amountCents: Number(intent.amount_cents),
          holdId: intent.hold_id,
          // The payer's remaining balance is the PAYER's to see — a merchant confirming
          // with a cpm token gets the payment result, never the customer's balance.
          ...(cpmJti === undefined
            ? { newAvailableBalanceCents: await payerAvailable(intent.payer_user_id) }
            : {}),
        });
      },
    );

    fastify.post(
      '/v1/payment-intents/:id/capture',
      { preHandler: [requireScopes('merchant:write'), idempotent()] },
      async (request, reply) => {
        const p = requireAuth(request);
        const merchant = await merchantByOwner(p);
        const body = (request.body ?? {}) as { amountCents?: number };
        const intent = await captureIntent(merchant, (request.params as { id: string }).id, body.amountCents);
        return reply.send({
          paymentIntentId: intent.id,
          state: intent.state,
          amountCents: Number(intent.amount_cents),
          feeCents: Number(intent.fee_cents),
          netCents: Number(intent.net_cents),
          refId: intent.ref_id,
          transactionId: intent.transaction_id,
          capturedAt: intent.captured_at?.toISOString(),
        });
      },
    );

    fastify.post(
      '/v1/payment-intents/:id/cancel',
      { preHandler: [requireScopes('merchant:write'), idempotent()] },
      async (request, reply) => {
        const p = requireAuth(request);
        const merchant = await merchantByOwner(p);
        const body = (request.body ?? {}) as { reason?: string };
        const intent = await cancelIntent(merchant, (request.params as { id: string }).id, body.reason ?? 'requested');
        return reply.send({ paymentIntentId: intent.id, state: intent.state });
      },
    );

    fastify.get('/v1/payment-intents/:id', { preHandler: requireAuth0 }, async (request) => {
      const p = requireAuth(request);
      const intent = await loadIntent((request.params as { id: string }).id);
      if (intent === null) {
        throw new AppError({ code: 'intent_not_found', httpStatus: 404, message: 'no such payment intent' });
      }
      const merchant = await getMerchant(intent.merchant_id);
      if (intent.payer_user_id !== p.userId && merchant?.ownerUserId !== p.userId) {
        throw new AppError({ code: 'not_a_party', httpStatus: 403, message: 'not a party to this payment' });
      }
      const { rows: refunds } = await query<{ id: string; amount_cents: string; created_at: Date }>(
        `SELECT id, amount_cents::text AS amount_cents, created_at
           FROM refunds WHERE payment_intent_id = $1 ORDER BY created_at`,
        [intent.id],
      );
      return {
        ...intentView(intent),
        refunds: refunds.map((r) => ({
          id: r.id,
          amountCents: Number(r.amount_cents),
          createdAt: r.created_at.toISOString(),
        })),
      };
    });

    // ── §5.3 in-store one-shot ────────────────────────────────────────────────────────────
    fastify.post(
      '/v1/payments',
      { preHandler: [requireAuth0, panGuard(), idempotent()] },
      async (request, reply) => {
        const p = requireAuth(request);
        const body = request.body as {
          qr?: string;
          merchantId?: string;
          customerToken?: string;
          amountCents?: number;
          note?: string;
        };
        assertBody(body);
        const idem = request.headers['idempotency-key'];
        const common = {
          ...(body.note !== undefined ? { note: body.note } : {}),
          ...(typeof idem === 'string' ? { idempotencyKey: idem } : {}),
          ip: request.ip,
        };

        let intent: IntentRow | QueuedCaptureAccepted;
        if (body.customerToken !== undefined) {
          // Merchant scanned the customer's QR.
          requireScope(p, 'merchant:write');
          const payload = verifyQr(body.customerToken);
          if (payload.t !== 'cpm') {
            throw new AppError({ code: 'qr_malformed', httpStatus: 400, message: 'not a customer token' });
          }
          if (typeof body.amountCents !== 'number') throw new ValidationError('amountCents is required');
          const merchant = await requireActive((await merchantByOwner(p)).id);
          intent = await oneShotCharge(
            {
              merchant,
              payerUserId: await tokenOwner(payload.jti),
              amountCents: body.amountCents,
              channel: 'qr_customer',
              cpmJti: payload.jti,
              ...common,
            },
            deps,
          );
        } else if (body.qr !== undefined) {
          // Payer scanned a merchant QR.
          requireScope(p, 'wallet:write');
          const payload = verifyQr(body.qr);
          if (payload.t === 'mpd') {
            // A dynamic QR names an existing intent: confirm it (capture is automatic).
            intent = await confirmIntent(payload.pi, { payerUserId: p.userId, ...common }, deps);
          } else if (payload.t === 'mps') {
            const amount = payload.amt ?? body.amountCents;
            if (amount === undefined) {
              throw new AppError({ code: 'amount_required_for_static_qr', httpStatus: 422, message: 'this QR carries no amount' });
            }
            const merchant = await requireActive(payload.mid);
            intent = await oneShotCharge(
              { merchant, payerUserId: p.userId, amountCents: amount, channel: 'qr_merchant_static', ...common },
              deps,
            );
          } else {
            throw new AppError({ code: 'qr_malformed', httpStatus: 400, message: 'a customer token goes in customerToken' });
          }
        } else if (body.merchantId !== undefined) {
          requireScope(p, 'wallet:write');
          if (typeof body.amountCents !== 'number') throw new ValidationError('amountCents is required');
          const merchant = await requireActive(body.merchantId);
          intent = await oneShotCharge(
            { merchant, payerUserId: p.userId, amountCents: body.amountCents, channel: 'online', ...common },
            deps,
          );
        } else {
          throw new ValidationError('one of qr, merchantId, customerToken is required');
        }

        // Split 12 §5: the ONE new outcome — the capture was queued behind a hot account.
        if ('hotWriteId' in intent) return reply.code(202).send(intent);

        const merchantName = (await getMerchant(intent.merchant_id))?.displayName;
        return reply.send({
          paymentId: intent.id,
          transactionId: intent.transaction_id,
          status: 'completed',
          amountCents: Number(intent.amount_cents),
          feeCents: Number(intent.fee_cents),
          merchantDisplayName: merchantName,
          // Same rule as confirm: merchant-scans-customer never sees the payer's balance.
          ...(body.customerToken === undefined
            ? { newAvailableBalanceCents: await payerAvailable(intent.payer_user_id) }
            : {}),
          createdAt: intent.created_at.toISOString(),
        });
      },
    );

    // ── §5.3 customer-presented QR tokens ─────────────────────────────────────────────────
    fastify.post(
      '/v1/wallet-qr',
      { preHandler: [requireScopes('wallet:write'), idempotent()] },
      async (request, reply) => {
        const p = requireAuth(request);
        const body = request.body as { maxAmountCents?: number; ttlSeconds?: number };
        assertBody(body);
        if (typeof body.maxAmountCents !== 'number' || body.maxAmountCents <= 0) {
          throw new ValidationError('maxAmountCents must be a positive integer');
        }
        const ttl = body.ttlSeconds ?? 60;
        if (ttl < 10 || ttl > 300) {
          throw new AppError({ code: 'ttl_out_of_range', httpStatus: 422, message: 'ttlSeconds must be 10–300' });
        }
        const { rows } = await query<{ id: string }>(
          `SELECT id FROM accounts WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = 'USD'`,
          [p.userId],
        );
        const walletId = rows[0]?.id;
        if (walletId === undefined) {
          throw new AppError({ code: 'kyc_required', httpStatus: 403, message: 'no wallet for this user' });
        }
        const id = newQrTokenId();
        const expiresAt = new Date(Date.now() + ttl * 1000);
        await query(
          `INSERT INTO wallet_qr_tokens (id, user_id, wallet_account_id, max_amount_cents, expires_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [id, p.userId, walletId, body.maxAmountCents, expiresAt],
        );
        return reply.status(201).send({
          id,
          token: mintCustomerToken({ jti: id, maxAmountCents: body.maxAmountCents, expiresAt }),
          expiresAt: expiresAt.toISOString(),
        });
      },
    );

    fastify.delete('/v1/wallet-qr/:id', { preHandler: requireScopes('wallet:write') }, async (request, reply) => {
      const p = requireAuth(request);
      const { id } = request.params as { id: string };
      const { rows } = await query<{ state: string }>(
        `SELECT state FROM wallet_qr_tokens WHERE id = $1 AND user_id = $2`,
        [id, p.userId],
      );
      const state = rows[0]?.state;
      if (state === undefined) {
        throw new AppError({ code: 'token_not_found', httpStatus: 404, message: 'no such token' });
      }
      if (state === 'consumed') {
        throw new AppError({ code: 'token_already_consumed', httpStatus: 409, message: 'this token was already used' });
      }
      await query(`UPDATE wallet_qr_tokens SET state = 'revoked' WHERE id = $1 AND state = 'active'`, [id]);
      return reply.status(204).send();
    });

    // ── §5.4 refunds and payouts ──────────────────────────────────────────────────────────
    fastify.post(
      '/v1/refunds',
      { preHandler: [requireScopes('merchant:write'), panGuard(), idempotent()] },
      async (request, reply) => {
        const p = requireAuth(request);
        const body = request.body as {
          paymentIntentId?: string;
          merchantRefundRef?: string;
          amountCents?: number;
          reason?: 'requested_by_customer' | 'duplicate' | 'fraudulent' | 'ops_correction';
        };
        assertBody(body);
        if (typeof body.paymentIntentId !== 'string' || typeof body.merchantRefundRef !== 'string') {
          throw new ValidationError('paymentIntentId and merchantRefundRef are required');
        }
        const merchant = await merchantByOwner(p);
        if (merchant.status !== 'active') {
          throw new AppError({ code: 'merchant_not_active', httpStatus: 403, message: 'this merchant cannot refund' });
        }
        const intent = await loadIntent(body.paymentIntentId);
        if (intent === null || intent.merchant_id !== merchant.id) {
          throw new AppError({ code: 'payment_not_found', httpStatus: 404, message: 'no such payment' });
        }
        const refund = await postRefund({
          paymentIntentId: body.paymentIntentId,
          merchantRefundRef: body.merchantRefundRef,
          ...(body.amountCents !== undefined ? { amountCents: body.amountCents } : {}),
          reason: body.reason ?? 'requested_by_customer',
          initiatedBy: 'merchant',
          actorId: p.userId,
        });
        // §5.4's deliberate asymmetry: a replay returns the ORIGINAL refund with 200.
        return reply.status(refund.replayed ? 200 : 201).send({
          refundId: refund.id,
          amountCents: refund.amountCents,
          feeCents: refund.feeCents,
          netCents: refund.netCents,
          refId: refund.refId,
          reversesRefId: refund.reversesRefId,
          merchantPayoutBalanceCents: refund.merchantPayoutBalanceCents,
        });
      },
    );

    fastify.get('/v1/merchants/:id/payouts', { preHandler: requireScopes('merchant:write') }, async (request) => {
      const p = requireAuth(request);
      const merchant = await requireOwnedMerchant(p, (request.params as { id: string }).id);
      const q = request.query as { state?: string; limit?: string; cursor?: string };
      const limit = Math.min(Number(q.limit ?? 20) || 20, 100);
      const { rows } = await query<PayoutRow>(
        `SELECT id, amount_cents::text AS amount_cents, state, failure_code,
                batch_date::text AS batch_date, created_at, updated_at
           FROM merchant_payouts
          WHERE merchant_id = $1
            AND ($2::text IS NULL OR state = $2)
            AND ($3::text IS NULL OR id < $3)
          ORDER BY id DESC
          LIMIT $4`,
        [merchant.id, q.state ?? null, q.cursor ?? null, limit + 1],
      );
      const page = rows.slice(0, limit);
      return {
        payouts: page.map(payoutView),
        ...(rows.length > limit ? { nextCursor: page[page.length - 1]?.id } : {}),
      };
    });

    fastify.get('/v1/payouts/:id', { preHandler: requireScopes('merchant:write') }, async (request) => {
      const p = requireAuth(request);
      const { rows } = await query<PayoutRow & { merchant_id: string }>(
        `SELECT id, merchant_id, amount_cents::text AS amount_cents, state, failure_code,
                batch_date::text AS batch_date, created_at, updated_at
           FROM merchant_payouts WHERE id = $1`,
        [(request.params as { id: string }).id],
      );
      const row = rows[0];
      if (row === undefined) {
        throw new AppError({ code: 'payout_not_found', httpStatus: 404, message: 'no such payout' });
      }
      await requireOwnedMerchant(p, row.merchant_id);
      return payoutView(row);
    });
  };
}

interface PayoutRow {
  id: string;
  amount_cents: string;
  state: string;
  failure_code: string | null;
  batch_date: string;
  created_at: Date;
  updated_at: Date;
}

function payoutView(row: PayoutRow): Record<string, unknown> {
  return {
    id: row.id,
    amountCents: Number(row.amount_cents),
    state: row.state,
    failureCode: row.failure_code,
    batchDate: row.batch_date,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** requireAuth as a preHandler (route handles its own scope split). */
async function requireAuth0(request: FastifyRequest): Promise<void> {
  requireAuth(request);
}

function requireScope(p: Principal, scope: 'wallet:write' | 'merchant:write'): void {
  if (!p.scopes.includes(scope)) {
    throw new ForbiddenError(`this operation requires the scope(s): ${scope}`);
  }
}

/** Resolve the payer behind a cpm token WITHOUT consuming it (consumption is in-tx). */
async function tokenOwner(jti: string): Promise<string> {
  const { rows } = await query<{ user_id: string }>(
    `SELECT user_id FROM wallet_qr_tokens WHERE id = $1`,
    [jti],
  );
  const userId = rows[0]?.user_id;
  if (userId === undefined) {
    throw new AppError({ code: 'qr_malformed', httpStatus: 400, message: 'unknown token' });
  }
  return userId;
}
