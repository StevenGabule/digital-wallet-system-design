/**
 * Split 14 §6.1 + §5 — issuing a card and the user-driven lifecycle. Nothing here moves money:
 * a card is a credential on the wallet, and every cent it spends goes through §6.2's decision.
 */
import type { Principal } from '@app/auth';
import { AppError, newId, ValidationError } from '@app/core';
import { query, type Tx, withTransaction } from '@app/db';
import { requireKycApproved } from '@app/kyc';
import { enqueueEvent } from '@app/outbox';
import {
  AUTH_COLUMNS,
  type AuthorizationRow,
  CARD_COLUMNS,
  type CardRow,
  lockCard,
  toAuthorization,
  toCard,
} from './repo.ts';
import {
  type AuthorizationStatus,
  BLOCKABLE_CATEGORIES,
  type BlockableCategory,
  type CancelReason,
  type Card,
  type CardAuthorization,
  type CardForm,
  type CardIssuingProcessor,
  CardNotFoundError,
  CardProcessorUnavailableError,
  CardStateError,
  type CardStatus,
  MAX_DAILY_LIMIT_CENTS,
  MAX_LIVE_CARDS,
  MAX_PER_TXN_LIMIT_CENTS,
} from './types.ts';

export interface IssueDeps {
  processor: CardIssuingProcessor;
}

type Queryable = Pick<Tx, 'query'>;

async function walletOf(userId: string): Promise<string> {
  const { rows } = await query<{ id: string }>(
    `SELECT id FROM accounts WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = 'USD'`,
    [userId],
  );
  const id = rows[0]?.id;
  // 03 opens the wallet on KYC approval, so an approved user without one is a broken
  // onboarding — a 409 the client cannot fix by retrying, not a 500.
  if (id === undefined) {
    throw new AppError({ code: 'wallet_not_found', httpStatus: 409, message: 'this user has no wallet' });
  }
  return id;
}

/** §2's caps. Read twice: once to fail fast, once under SERIALIZABLE where it binds. */
async function assertCaps(q: Queryable, userId: string, form: CardForm): Promise<void> {
  const { rows } = await q.query<{ live: string; physical: string }>(
    `SELECT count(*) FILTER (WHERE status <> 'canceled')::text AS live,
            count(*) FILTER (WHERE status <> 'canceled' AND form = 'physical')::text AS physical
       FROM cards WHERE user_id = $1`,
    [userId],
  );
  if (Number(rows[0]?.live ?? 0) >= MAX_LIVE_CARDS) {
    throw new CardStateError('card_limit_reached', `at most ${MAX_LIVE_CARDS} live cards per user`);
  }
  if (form === 'physical' && Number(rows[0]?.physical ?? 0) >= 1) {
    throw new CardStateError('physical_card_limit_reached', 'at most one live physical card per user');
  }
}

/**
 * §6.1. The processor call sits OUTSIDE any transaction — a network call never holds a row
 * lock — and BEFORE our insert, so a processor failure commits nothing here. The processor is
 * idempotent on the pre-minted id; a crash between its answer and our COMMIT leaves an orphan
 * card nobody holds a number for, which every authorization declines (`card_not_found`).
 */
export async function issueCard(
  principal: Principal,
  args: { form: CardForm },
  deps: IssueDeps,
): Promise<Card> {
  if (args.form !== 'virtual' && args.form !== 'physical') {
    throw new ValidationError('form must be virtual or physical', { code: 'invalid_body' });
  }
  await requireKycApproved(principal.userId);
  const walletAccountId = await walletOf(principal.userId);
  await assertCaps({ query }, principal.userId, args.form);

  const cardId = newId('crd');
  let provisioned;
  try {
    provisioned = await deps.processor.provisionCard({ cardId, userId: principal.userId, form: args.form });
  } catch (e) {
    throw new CardProcessorUnavailableError(e);
  }

  return withTransaction(
    async (tx) => {
      await assertCaps(tx, principal.userId, args.form);
      // A virtual card is usable the moment it exists; a physical one waits for the holder to
      // prove it arrived (activate with last4).
      const status: CardStatus = args.form === 'virtual' ? 'active' : 'inactive';
      let inserted: CardRow | undefined;
      try {
        const { rows } = await tx.query<CardRow>(
          `INSERT INTO cards (id, user_id, wallet_account_id, form, status, processor_token, brand,
                              last4, exp_month, exp_year, activated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
                   CASE WHEN $5 = 'active' THEN now() END)
           RETURNING ${CARD_COLUMNS}`,
          [
            cardId,
            principal.userId,
            walletAccountId,
            args.form,
            status,
            provisioned.processorToken,
            provisioned.brand,
            provisioned.last4,
            provisioned.expMonth,
            provisioned.expYear,
          ],
        );
        inserted = rows[0];
      } catch (e) {
        // The partial unique index is the backstop for the physical cap.
        if ((e as { code?: string }).code === '23505' && String((e as { constraint?: string }).constraint) === 'cards_one_live_physical') {
          throw new CardStateError('physical_card_limit_reached', 'at most one live physical card per user');
        }
        throw e;
      }
      if (inserted === undefined) throw new Error('issueCard: INSERT returned no rows');
      await enqueueEvent(tx, {
        type: 'card.issued',
        aggregateId: cardId,
        payload: {
          cardId,
          userId: principal.userId,
          form: args.form,
          status,
          last4: provisioned.last4,
          occurredAt: inserted.created_at.toISOString(),
        },
      });
      return toCard(inserted);
    },
    { isolation: 'serializable' },
  );
}

/** Owner-scoped lock: another user's card is a 404, never a 403 (§5). */
async function lockOwned(tx: Tx, principal: Principal, cardId: string): Promise<CardRow> {
  const row = await lockCard(tx, cardId);
  if (row === undefined || row.user_id !== principal.userId) throw new CardNotFoundError();
  return row;
}

async function setStatus(tx: Tx, row: CardRow, to: CardStatus, extraSql = '', extraParams: unknown[] = []): Promise<CardRow> {
  const { rows } = await tx.query<CardRow>(
    `UPDATE cards SET status = $2, updated_at = now() ${extraSql}
      WHERE id = $1
      RETURNING ${CARD_COLUMNS}`,
    [row.id, to, ...extraParams],
  );
  const updated = rows[0];
  if (updated === undefined) throw new Error('card status UPDATE returned no rows');
  await enqueueEvent(tx, {
    type: 'card.status_changed',
    aggregateId: row.id,
    payload: { cardId: row.id, userId: row.user_id, from: row.status, to },
  });
  return updated;
}

export async function activateCard(principal: Principal, cardId: string, args: { last4: unknown }): Promise<Card> {
  return withTransaction(
    async (tx) => {
      const row = await lockOwned(tx, principal, cardId);
      if (row.status === 'active' || row.status === 'frozen') return toCard(row); // idempotent
      if (row.status === 'canceled') throw new CardStateError('card_canceled', 'this card is canceled');
      // Only a physical card is ever inactive; the holder proves it arrived.
      if (typeof args.last4 !== 'string' || args.last4 !== row.last4.trim()) {
        throw new AppError({ code: 'last4_mismatch', httpStatus: 422, message: 'the last four digits do not match this card' });
      }
      return toCard(await setStatus(tx, row, 'active', ', activated_at = now()'));
    },
    { isolation: 'serializable' },
  );
}

export async function setCardFrozen(principal: Principal, cardId: string, frozen: boolean): Promise<Card> {
  return withTransaction(
    async (tx) => {
      const row = await lockOwned(tx, principal, cardId);
      if (row.status === 'canceled') throw new CardStateError('card_canceled', 'this card is canceled');
      if (row.status === 'inactive') throw new CardStateError('card_not_active', 'activate this card first');
      const target: CardStatus = frozen ? 'frozen' : 'active';
      if (row.status === target) return toCard(row); // idempotent by state
      return toCard(await setStatus(tx, row, target));
    },
    { isolation: 'serializable' },
  );
}

const CANCEL_REASONS: readonly CancelReason[] = ['lost', 'stolen', 'user_request'];

/**
 * Terminal. Open authorizations stay open: the merchant may still clear them, and §1's second
 * claim says a clearing is an obligation — canceling the plastic does not cancel the debt.
 */
export async function cancelCard(principal: Principal, cardId: string, reason: unknown): Promise<Card> {
  const why = reason === undefined ? 'user_request' : reason;
  if (typeof why !== 'string' || !CANCEL_REASONS.includes(why as CancelReason)) {
    throw new ValidationError('reason must be lost, stolen or user_request', { code: 'invalid_body' });
  }
  return withTransaction(
    async (tx) => {
      const row = await lockOwned(tx, principal, cardId);
      if (row.status === 'canceled') return toCard(row); // idempotent; the first reason stands
      return toCard(
        await setStatus(tx, row, 'canceled', ', canceled_at = now(), cancel_reason = $3', [why]),
      );
    },
    { isolation: 'serializable' },
  );
}

function boundedCents(v: unknown, field: string, max: number): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > max) {
    throw new ValidationError(`${field} must be an integer between 1 and ${max}`, { code: 'invalid_body', field });
  }
  return v;
}

export async function updateSpendingControls(
  principal: Principal,
  cardId: string,
  patch: { perTransactionLimitCents?: unknown; dailyLimitCents?: unknown; blockedCategories?: unknown },
): Promise<Card> {
  const perTxn =
    patch.perTransactionLimitCents === undefined
      ? undefined
      : boundedCents(patch.perTransactionLimitCents, 'perTransactionLimitCents', MAX_PER_TXN_LIMIT_CENTS);
  const daily =
    patch.dailyLimitCents === undefined
      ? undefined
      : boundedCents(patch.dailyLimitCents, 'dailyLimitCents', MAX_DAILY_LIMIT_CENTS);
  let categories: BlockableCategory[] | undefined;
  if (patch.blockedCategories !== undefined) {
    if (
      !Array.isArray(patch.blockedCategories) ||
      !patch.blockedCategories.every((c) => BLOCKABLE_CATEGORIES.includes(c as BlockableCategory))
    ) {
      throw new ValidationError(`blockedCategories must be a subset of ${BLOCKABLE_CATEGORIES.join(', ')}`, {
        code: 'invalid_body',
      });
    }
    categories = [...new Set(patch.blockedCategories as BlockableCategory[])].sort();
  }
  if (perTxn === undefined && daily === undefined && categories === undefined) {
    throw new ValidationError('nothing to update', { code: 'invalid_body' });
  }

  return withTransaction(
    async (tx) => {
      const row = await lockOwned(tx, principal, cardId);
      if (row.status === 'canceled') throw new CardStateError('card_canceled', 'this card is canceled');
      const nextPerTxn = perTxn ?? Number(row.per_txn_limit_cents);
      const nextDaily = daily ?? Number(row.daily_limit_cents);
      if (nextPerTxn > nextDaily) {
        throw new ValidationError('the per-transaction limit cannot exceed the daily limit', {
          code: 'invalid_body',
        });
      }
      const { rows } = await tx.query<CardRow>(
        `UPDATE cards SET per_txn_limit_cents = $2, daily_limit_cents = $3,
                          blocked_categories = $4::text[], updated_at = now()
          WHERE id = $1
          RETURNING ${CARD_COLUMNS}`,
        [row.id, nextPerTxn, nextDaily, categories ?? row.blocked_categories],
      );
      const updated = rows[0];
      if (updated === undefined) throw new Error('controls UPDATE returned no rows');
      const card = toCard(updated);
      await enqueueEvent(tx, {
        type: 'card.controls_updated',
        aggregateId: row.id,
        payload: { cardId: row.id, userId: row.user_id, controls: card.controls },
      });
      return card;
    },
    { isolation: 'serializable' },
  );
}

export async function getCard(principal: Principal, cardId: string): Promise<Card> {
  const { rows } = await query<CardRow>(`SELECT ${CARD_COLUMNS} FROM cards WHERE id = $1`, [cardId]);
  const row = rows[0];
  if (row === undefined || row.user_id !== principal.userId) throw new CardNotFoundError();
  return toCard(row);
}

export async function listCards(principal: Principal, opts: { includeCanceled?: boolean } = {}): Promise<Card[]> {
  const { rows } = await query<CardRow>(
    `SELECT ${CARD_COLUMNS} FROM cards
      WHERE user_id = $1 AND ($2 OR status <> 'canceled')
      ORDER BY created_at DESC, id`,
    [principal.userId, opts.includeCanceled === true],
  );
  return rows.map(toCard);
}

const AUTH_STATUSES: readonly AuthorizationStatus[] = ['approved', 'declined', 'reversed', 'expired', 'closed'];

export async function listAuthorizations(
  principal: Principal,
  cardId: string,
  opts: { status?: unknown } = {},
): Promise<CardAuthorization[]> {
  await getCard(principal, cardId); // ownership: 404 for someone else's card
  if (opts.status !== undefined && !AUTH_STATUSES.includes(opts.status as AuthorizationStatus)) {
    throw new ValidationError(`status must be one of ${AUTH_STATUSES.join(', ')}`, { code: 'invalid_query' });
  }
  const { rows } = await query<AuthorizationRow>(
    `SELECT ${AUTH_COLUMNS} FROM card_authorizations
      WHERE card_id = $1 AND ($2::text IS NULL OR status = $2)
      ORDER BY created_at DESC, id
      LIMIT 100`,
    [cardId, opts.status ?? null],
  );
  return rows.map(toAuthorization);
}
