/** Split 14 §3 — row shapes and their mapping. The processor token never leaves this file's
 *  callers except inside the webhook lookup; no view or event carries it. */
import type { Tx } from '@app/db';
import type {
  AuthorizationStatus,
  BlockableCategory,
  CancelReason,
  Card,
  CardAuthorization,
  CardForm,
  CardStatus,
  DeclineReason,
} from './types.ts';

export interface CardRow {
  id: string;
  user_id: string;
  wallet_account_id: string;
  form: CardForm;
  status: CardStatus;
  processor_token: string;
  brand: 'visa' | 'mastercard';
  last4: string;
  exp_month: number;
  exp_year: number;
  per_txn_limit_cents: string;
  daily_limit_cents: string;
  blocked_categories: BlockableCategory[];
  cancel_reason: CancelReason | null;
  activated_at: Date | null;
  canceled_at: Date | null;
  created_at: Date;
}

export function toCard(r: CardRow): Card {
  return {
    id: r.id,
    userId: r.user_id,
    walletAccountId: r.wallet_account_id,
    form: r.form,
    status: r.status,
    brand: r.brand,
    last4: r.last4,
    expMonth: Number(r.exp_month),
    expYear: Number(r.exp_year),
    controls: {
      perTransactionLimitCents: Number(r.per_txn_limit_cents),
      dailyLimitCents: Number(r.daily_limit_cents),
      blockedCategories: [...r.blocked_categories],
    },
    cancelReason: r.cancel_reason,
    activatedAt: r.activated_at,
    canceledAt: r.canceled_at,
    createdAt: r.created_at,
  };
}

/** The HTTP card view — §5: id, form, status, brand, last4, expiry, controls, timestamps. */
export function cardView(c: Card): Record<string, unknown> {
  return {
    cardId: c.id,
    form: c.form,
    status: c.status,
    brand: c.brand,
    last4: c.last4,
    expMonth: c.expMonth,
    expYear: c.expYear,
    controls: c.controls,
    cancelReason: c.cancelReason,
    createdAt: c.createdAt.toISOString(),
    activatedAt: c.activatedAt?.toISOString() ?? null,
    canceledAt: c.canceledAt?.toISOString() ?? null,
  };
}

export interface AuthorizationRow {
  id: string;
  card_id: string;
  user_id: string;
  wallet_account_id: string;
  network_auth_id: string;
  status: AuthorizationStatus;
  decline_reason: DeclineReason | null;
  requested_cents: string;
  approved_cents: string;
  captured_cents: string;
  hold_id: string | null;
  hold_seq: number;
  merchant_name: string;
  merchant_mcc: string;
  merchant_country: string | null;
  expires_at: Date | null;
  created_at: Date;
}

export function toAuthorization(r: AuthorizationRow): CardAuthorization {
  return {
    id: r.id,
    cardId: r.card_id,
    networkAuthId: r.network_auth_id,
    status: r.status,
    declineReason: r.decline_reason,
    requestedCents: Number(r.requested_cents),
    approvedCents: Number(r.approved_cents),
    capturedCents: Number(r.captured_cents),
    holdId: r.hold_id,
    merchantName: r.merchant_name,
    merchantMcc: r.merchant_mcc.trim(),
    merchantCountry: r.merchant_country?.trim() ?? null,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
  };
}

export function authorizationView(a: CardAuthorization): Record<string, unknown> {
  return {
    authorizationId: a.id,
    status: a.status,
    declineReason: a.declineReason,
    requestedAmountCents: a.requestedCents,
    approvedAmountCents: a.approvedCents,
    capturedAmountCents: a.capturedCents,
    pendingAmountCents: a.status === 'approved' ? a.approvedCents - a.capturedCents : 0,
    merchantName: a.merchantName,
    merchantMcc: a.merchantMcc,
    createdAt: a.createdAt.toISOString(),
    expiresAt: a.expiresAt?.toISOString() ?? null,
  };
}

export const CARD_COLUMNS = `id, user_id, wallet_account_id, form, status, processor_token, brand, last4,
  exp_month, exp_year, per_txn_limit_cents::text AS per_txn_limit_cents,
  daily_limit_cents::text AS daily_limit_cents, blocked_categories, cancel_reason,
  activated_at, canceled_at, created_at`;

export const AUTH_COLUMNS = `id, card_id, user_id, wallet_account_id, network_auth_id, status,
  decline_reason, requested_cents::text AS requested_cents, approved_cents::text AS approved_cents,
  captured_cents::text AS captured_cents, hold_id, hold_seq, merchant_name, merchant_mcc,
  merchant_country, expires_at, created_at`;

type Queryable = Pick<Tx, 'query'>;

/**
 * `FOR NO KEY UPDATE`, never `FOR UPDATE`: every row that references a card (an event, an
 * authorization, a transaction) takes `FOR KEY SHARE` on it through its foreign key, and
 * `FOR UPDATE` conflicts with that. Two messages for one card would each insert their event
 * row (KEY SHARE) and then wait on the other's share for `FOR UPDATE` — a deadlock on every
 * concurrent pair. NO KEY UPDATE still excludes every other card locker.
 */
export async function lockCard(tx: Queryable, cardId: string): Promise<CardRow | undefined> {
  const { rows } = await tx.query<CardRow>(
    `SELECT ${CARD_COLUMNS} FROM cards WHERE id = $1 FOR NO KEY UPDATE`,
    [cardId],
  );
  return rows[0];
}
