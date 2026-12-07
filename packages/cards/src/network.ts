/**
 * Split 14 §6.2–§6.6 — the issuer processor's webhook: receive (verify raw bytes, cap, scan,
 * parse, dedupe) and handle (decide, reverse, clear, refund) — each message in ONE
 * `SERIALIZABLE` transaction whose first write claims the provider event id, so a concurrent
 * redelivery waits on the unique index and then reads the first copy's answer.
 *
 * Lock order, everywhere in this file: card row → authorization row → hold row → account rows
 * in sorted order (02's `postEntries`). 02's hold sweeper locks holds only, so no cycle exists.
 * Card and authorization rows are locked `FOR NO KEY UPDATE` (see `lockCard`).
 *
 * Contention: a message that waits on a card's lock wakes with a snapshot older than the
 * holder's commit, so its wallet lock raises 40001 and `withTransaction` re-runs it. A burst
 * on ONE card can exhaust the retries; that surfaces as a 503, which the processor redelivers
 * under the same event id — nothing of the failed attempt was kept.
 */
import { createHash } from 'node:crypto';
import { getConfig } from '@app/config';
import { AppError, correlationId, log, Money, newId } from '@app/core';
import { query, type Tx, TxRolledBack, withTransaction } from '@app/db';
import { KycNotApprovedError, requireKycApproved } from '@app/kyc';
import {
  AccountNotActiveError,
  assessWithDeadline,
  InsufficientFundsError,
  placeHold,
  postEntries,
  releaseHold,
  RiskUnavailableError,
  type Leg,
  type RiskGate,
} from '@app/ledger';
import { enqueueEvent } from '@app/outbox';
import { containsLuhnValidPan, findPanPath, type RailClock, SystemRailClock, verifyRailSignature } from '@app/rails';
import { AUTH_COLUMNS, type AuthorizationRow, CARD_COLUMNS, type CardRow, lockCard } from './repo.ts';
import {
  cardStateDecline,
  controlsDecline,
  dailyLimitDecline,
  splitClearing,
  validateAmount,
} from './rules.ts';
import {
  type AuthorizationRequestMessage,
  AUTHORIZATION_VALIDITY_DAYS,
  CardDecline,
  type ClearingMessage,
  type DeclineReason,
  type IncrementalAuthorizationMessage,
  type NetworkMessage,
  type NetworkResponse,
  type RefundMessage,
  type ReversalMessage,
  SystemReadOnlyForCardsError,
} from './types.ts';

export const CARD_SETTLEMENT = 'acc_card_settlement_usd';
export const SUSPENSE = 'acc_suspense_usd';
const MAX_BODY_BYTES = 64 * 1024;
/** A clearing or refund amount above this is a malformed message, not money. */
const MAX_POSTING_CENTS = 100_000_000;

export interface NetworkDeps {
  riskGate: RiskGate;
  clock?: RailClock;
}

// ── receive ───────────────────────────────────────────────────────────────────────────────

const malformed = (message: string): AppError =>
  new AppError({ code: 'malformed_payload', httpStatus: 400, message });

const TOKEN_RE = /^[a-z][a-z0-9]{1,11}_[A-Za-z0-9_-]{8,120}$/; // 04's token_ref shape
const MCC_RE = /^[0-9]{4}$/;

function idField(o: Record<string, unknown>, key: string, max = 64): string {
  const v = o[key];
  if (typeof v !== 'string' || v.length < 1 || v.length > max) throw malformed(`${key} is required`);
  return v;
}

function postingAmount(o: Record<string, unknown>): number {
  const v = o.amountCents;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0 || v > MAX_POSTING_CENTS) {
    throw malformed('amountCents must be a positive integer');
  }
  return v;
}

function merchant(o: Record<string, unknown>): { merchantName: string; merchantMcc: string; merchantCountry: string | null } {
  const name = typeof o.merchantName === 'string' ? o.merchantName.trim() : '';
  if (name.length < 1 || name.length > 64) throw malformed('merchantName must be 1–64 characters');
  if (typeof o.merchantMcc !== 'string' || !MCC_RE.test(o.merchantMcc)) throw malformed('merchantMcc must be 4 digits');
  const country = o.merchantCountry ?? null;
  if (country !== null && (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country))) {
    throw malformed('merchantCountry must be ISO 3166 alpha-2');
  }
  return { merchantName: name, merchantMcc: o.merchantMcc, merchantCountry: country };
}

/** Shape validation only. Amount/currency problems on an AUTHORIZATION are a decline, not a 400. */
export function parseNetworkMessage(o: Record<string, unknown>): NetworkMessage {
  const eventId = idField(o, 'eventId', 128);
  const cardToken = o.cardToken;
  if (typeof cardToken !== 'string' || !TOKEN_RE.test(cardToken)) throw malformed('cardToken is malformed');
  switch (o.type) {
    case 'authorization.request':
      return {
        eventId,
        type: 'authorization.request',
        cardToken,
        authorizationId: idField(o, 'authorizationId'),
        amountCents: o.amountCents as number,
        currency: typeof o.currency === 'string' ? o.currency : '',
        ...merchant(o),
      };
    case 'authorization.incremental':
      return {
        eventId,
        type: 'authorization.incremental',
        cardToken,
        authorizationId: idField(o, 'authorizationId'),
        amountCents: o.amountCents as number,
        currency: typeof o.currency === 'string' ? o.currency : '',
      };
    case 'authorization.reversal': {
      const amount = o.amountCents ?? null;
      if (amount !== null && (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0)) {
        throw malformed('amountCents must be a positive integer when present');
      }
      return {
        eventId,
        type: 'authorization.reversal',
        cardToken,
        authorizationId: idField(o, 'authorizationId'),
        amountCents: amount,
      };
    }
    case 'clearing': {
      if (o.currency !== 'USD') throw malformed('clearings are USD only (X4)');
      const authorizationId = o.authorizationId ?? null;
      if (authorizationId !== null && (typeof authorizationId !== 'string' || authorizationId.length > 64)) {
        throw malformed('authorizationId must be a string or null');
      }
      return {
        eventId,
        type: 'clearing',
        cardToken,
        clearingId: idField(o, 'clearingId'),
        authorizationId,
        amountCents: postingAmount(o),
        currency: 'USD',
        final: o.final === undefined ? true : o.final === true,
        ...merchant(o),
      };
    }
    case 'refund': {
      if (o.currency !== 'USD') throw malformed('refunds are USD only (X4)');
      const authorizationId = o.authorizationId ?? null;
      if (authorizationId !== null && (typeof authorizationId !== 'string' || authorizationId.length > 64)) {
        throw malformed('authorizationId must be a string or null');
      }
      return {
        eventId,
        type: 'refund',
        cardToken,
        refundId: idField(o, 'refundId'),
        authorizationId,
        amountCents: postingAmount(o),
        currency: 'USD',
        ...merchant(o),
      };
    }
    default:
      throw malformed('unknown message type');
  }
}

/**
 * §5 / §6.7. Signature over the RAW bytes first — a JSON round-trip's HMAC is a different
 * HMAC — then the PAN scan over the whole body, then the parse, then the same scan over every
 * parsed value and key: a JSON escape (`\u0034`) hides a digit from the bytes, not from the
 * value that would be stored (plan V8). Nothing above the dedupe touches a table.
 */
export async function receiveNetworkMessage(
  raw: { rawBody: Buffer; signatureHeader: string },
  deps: NetworkDeps,
): Promise<NetworkResponse> {
  if (raw.rawBody.length > MAX_BODY_BYTES) {
    throw new AppError({ code: 'payload_too_large', httpStatus: 413, message: 'body exceeds 64 KiB' });
  }
  const verdict = await verifyRailSignature(
    raw.rawBody,
    raw.signatureHeader,
    getConfig().cardIssuing.webhookSecret,
    deps.clock ?? SystemRailClock,
  );
  if (!verdict.ok) {
    const code =
      verdict.reason === 'stale' ? 'signature_timestamp_skew' : verdict.reason === 'malformed' ? 'malformed_header' : 'invalid_signature';
    log.warn({ reasonCode: code }, 'card network webhook rejected before parse');
    throw new AppError({ code, httpStatus: 401, message: 'signature verification failed' });
  }
  const text = raw.rawBody.toString('utf8');
  // No key is exempt: the processor's ids are not bare digit runs, and a processor whose ids
  // were would have to be exempted field by field, deliberately (05 exempts trace numbers).
  if (containsLuhnValidPan(text)) {
    log.error({ reasonCode: 'pan_shaped_content' }, 'PAN-shaped card network webhook rejected');
    throw new AppError({ code: 'pan_shaped_content', httpStatus: 422, message: 'rejected' });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw malformed('unparseable body');
  }
  const panPath = findPanPath(parsed);
  if (panPath !== undefined) {
    log.error({ reasonCode: 'pan_shaped_content', path: panPath }, 'PAN-shaped card network webhook rejected after parse');
    throw new AppError({ code: 'pan_shaped_content', httpStatus: 422, message: 'rejected' });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw malformed('body must be an object');
  const message = parseNetworkMessage(parsed as Record<string, unknown>);
  const digest = createHash('sha256').update(raw.rawBody).digest();

  // Redelivery fast path: the first answer, byte-identical, before any risk call.
  const stored = await storedOutcome({ query }, message.eventId, digest);
  if (stored !== null) return stored;

  switch (message.type) {
    case 'authorization.request':
      return handleAuthorizationRequest(message, digest, deps);
    case 'authorization.incremental':
      return handleIncrement(message, digest, deps);
    case 'authorization.reversal':
      return handleReversal(message, digest);
    case 'clearing':
      return handleClearing(message, digest);
    case 'refund':
      return handleRefund(message, digest);
  }
}

// ── the webhook ledger ────────────────────────────────────────────────────────────────────

type Queryable = Pick<Tx, 'query'>;

async function storedOutcome(q: Queryable, eventId: string, digest: Buffer): Promise<NetworkResponse | null> {
  const { rows } = await q.query<{ body_sha256: Buffer; outcome: NetworkResponse & { pending?: true } }>(
    `SELECT body_sha256, outcome FROM card_network_events WHERE provider_event_id = $1`,
    [eventId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  if (!row.body_sha256.equals(digest)) {
    throw new AppError({
      code: 'event_id_reused',
      httpStatus: 422,
      message: 'this event id was already delivered with a different body',
    });
  }
  return row.outcome;
}

/** The transaction's FIRST write. A concurrent copy blocks here until this one finishes. */
async function claimEvent(tx: Tx, m: NetworkMessage, digest: Buffer, cardId: string | null): Promise<boolean> {
  const inserted = await tx.query(
    `INSERT INTO card_network_events (provider_event_id, event_type, card_id, body_sha256, outcome)
     VALUES ($1, $2, $3, $4, '{"pending": true}'::jsonb)
     ON CONFLICT (provider_event_id) DO NOTHING`,
    [m.eventId, m.type, cardId, digest],
  );
  return (inserted.rowCount ?? 0) > 0;
}

async function settleOutcome(tx: Tx, eventId: string, outcome: NetworkResponse): Promise<NetworkResponse> {
  await tx.query(`UPDATE card_network_events SET outcome = $2::jsonb WHERE provider_event_id = $1`, [
    eventId,
    JSON.stringify(outcome),
  ]);
  return outcome;
}

async function alreadyAnswered(tx: Tx, m: NetworkMessage, digest: Buffer): Promise<NetworkResponse> {
  const stored = await storedOutcome(tx, m.eventId, digest);
  if (stored === null) throw new Error('card network event vanished between claim and read');
  return stored;
}

// ── shared lookups ────────────────────────────────────────────────────────────────────────

async function cardByToken(q: Queryable, token: string): Promise<CardRow | undefined> {
  const { rows } = await q.query<CardRow>(`SELECT ${CARD_COLUMNS} FROM cards WHERE processor_token = $1`, [token]);
  return rows[0];
}

/** NO KEY UPDATE for the reason `lockCard` gives: card_transactions references this row. */
async function lockAuthorization(tx: Tx, cardId: string, networkAuthId: string): Promise<AuthorizationRow | undefined> {
  const { rows } = await tx.query<AuthorizationRow>(
    `SELECT ${AUTH_COLUMNS} FROM card_authorizations
      WHERE card_id = $1 AND network_auth_id = $2
        FOR NO KEY UPDATE`,
    [cardId, networkAuthId],
  );
  return rows[0];
}

interface WalletFacts {
  status: 'active' | 'frozen' | 'closed';
  availableCents: bigint;
}

/**
 * A PLAIN read — never `FOR UPDATE` here. Locking the wallet ahead of `postEntries` would take
 * it out of sorted order against a concurrent refund (card_settlement < wallet). If the row
 * changes after this snapshot, postEntries' own lock raises 40001 and the whole decision
 * re-runs on fresh numbers.
 */
async function walletFacts(tx: Tx, walletId: string): Promise<WalletFacts> {
  const { rows } = await tx.query<{ status: WalletFacts['status']; balance_cents: string; pending_cents: string }>(
    `SELECT status, balance_cents::text AS balance_cents, pending_cents::text AS pending_cents
       FROM accounts WHERE id = $1`,
    [walletId],
  );
  const r = rows[0];
  if (r === undefined) throw new Error(`card wallet ${walletId} does not exist`);
  const balance = BigInt(r.balance_cents);
  const pending = BigInt(r.pending_cents);
  return { status: r.status, availableCents: balance + (pending < 0n ? pending : 0n) };
}

async function degraded(tx: Tx): Promise<boolean> {
  const { rows } = await tx.query<{ mode: string }>(`SELECT mode FROM ops_degradation_mode WHERE id = 1`);
  const mode = rows[0]?.mode;
  return mode !== undefined && mode !== 'full';
}

async function holdExpiry(tx: Tx): Promise<Date> {
  // The DATABASE clock, exactly as placeHold bounds-checks it; a minute inside 02's 7-day cap.
  const { rows } = await tx.query<{ at: Date }>(
    `SELECT now() + make_interval(days => $1) - interval '1 minute' AS at`,
    [AUTHORIZATION_VALIDITY_DAYS],
  );
  const at = rows[0]?.at;
  if (at === undefined) throw new Error('hold expiry query returned no rows');
  return at;
}

async function stillValid(tx: Tx, expiresAt: Date | null): Promise<boolean> {
  if (expiresAt === null) return false;
  const { rows } = await tx.query<{ ok: boolean }>(`SELECT $1::timestamptz > now() + interval '1 second' AS ok`, [expiresAt]);
  return rows[0]?.ok === true;
}

/**
 * Spend counted by the rolling-24h limit, per authorization made in the window: an OPEN one
 * counts what it still reserves plus what it has cleared (its approved amount — the CHECK
 * keeps that above the captured part); any other counts only what actually cleared. A
 * reversed or expired authorization therefore stops counting, and an over-capture (a tip)
 * counts at what the merchant really took.
 */
async function spentLast24h(tx: Tx, cardId: string): Promise<number> {
  const { rows } = await tx.query<{ spent: string }>(
    `SELECT COALESCE(sum(CASE WHEN status = 'approved' THEN approved_cents ELSE captured_cents END), 0)::text
              AS spent
       FROM card_authorizations
      WHERE card_id = $1 AND status <> 'declined'
        AND created_at > now() - interval '24 hours'`,
    [cardId],
  );
  return Number(rows[0]?.spent ?? 0);
}

/** The in-transaction checks shared by a request and an increment, in §6.2's precedence. */
async function gateInTx(
  tx: Tx,
  card: CardRow,
  args: { amountCents: number; currency: string; mcc: string; totalCents: number; risk: RiskVerdict },
): Promise<void> {
  const invalid = validateAmount(args.amountCents, args.currency);
  if (invalid !== null) throw new CardDecline(invalid);
  const cardDecline = cardStateDecline(
    { status: card.status, expMonth: Number(card.exp_month), expYear: Number(card.exp_year) },
    new Date(),
  );
  if (cardDecline !== null) throw new CardDecline(cardDecline);
  try {
    await requireKycApproved(card.user_id, { tx }); // in-transaction: 03's TOCTOU rule
  } catch (e) {
    if (e instanceof KycNotApprovedError) throw new CardDecline('kyc_not_approved');
    throw e;
  }
  const wallet = await walletFacts(tx, card.wallet_account_id);
  if (wallet.status === 'frozen') throw new CardDecline('account_frozen');
  if (wallet.status === 'closed') throw new CardDecline('account_closed');
  if (await degraded(tx)) throw new CardDecline('system_read_only');
  const control = controlsDecline(
    { perTxnLimitCents: Number(card.per_txn_limit_cents), blockedCategories: card.blocked_categories },
    args.mcc,
    args.totalCents,
  );
  if (control !== null) throw new CardDecline(control);
  const daily = dailyLimitDecline(await spentLast24h(tx, card.id), args.amountCents, Number(card.daily_limit_cents));
  if (daily !== null) throw new CardDecline(daily);
  if (args.risk.kind === 'block') throw new CardDecline('risk_blocked');
  if (args.risk.kind === 'unavailable') throw new CardDecline('risk_unavailable');
  // Skipped because a pre-check failed moments ago and the state has since changed: decline
  // with what the pre-check saw rather than approve without a risk verdict.
  if (args.risk.kind === 'skipped') throw new CardDecline(args.risk.because);
}

type RiskVerdict =
  | { kind: 'allow' }
  | { kind: 'block' }
  | { kind: 'unavailable' }
  | { kind: 'skipped'; because: DeclineReason };

/** 02's rule: the risk call happens before the transaction opens, never inside it. */
async function assessRisk(
  deps: NetworkDeps,
  card: CardRow,
  m: { eventId: string; amountCents: number },
  preDecline: DeclineReason | null,
): Promise<RiskVerdict> {
  if (preDecline !== null) return { kind: 'skipped', because: preDecline };
  try {
    const decision = await assessWithDeadline(deps.riskGate, {
      action: 'card_authorization',
      principal: { userId: card.user_id, scopes: [] },
      fromAccountId: card.wallet_account_id,
      toAccountId: CARD_SETTLEMENT,
      amountCents: Money.fromCents(m.amountCents),
      currency: 'USD',
      idempotencyKey: m.eventId,
      correlationId: correlationId(),
      occurredAt: new Date(),
    });
    return decision.decision === 'allow' ? { kind: 'allow' } : { kind: 'block' };
  } catch (e) {
    if (e instanceof RiskUnavailableError) return { kind: 'unavailable' };
    throw e;
  }
}

function preCheck(card: CardRow, amountCents: number, currency: string, mcc: string, totalCents: number): DeclineReason | null {
  return (
    validateAmount(amountCents, currency) ??
    cardStateDecline({ status: card.status, expMonth: Number(card.exp_month), expYear: Number(card.exp_year) }, new Date()) ??
    controlsDecline(
      { perTxnLimitCents: Number(card.per_txn_limit_cents), blockedCategories: card.blocked_categories },
      mcc,
      totalCents,
    )
  );
}

/** Funds: 02's solvency assertion speaks through its error types; translate, never swallow. */
async function reserve(tx: Tx, walletId: string, amountCents: number, sagaId: string, expiresAt: Date): Promise<string> {
  try {
    const hold = await placeHold(tx, {
      accountId: walletId,
      amountCents: Money.fromCents(amountCents),
      sagaId,
      expiresAt,
    });
    return hold.id;
  } catch (e) {
    if (e instanceof InsufficientFundsError) throw new CardDecline('insufficient_funds');
    if (e instanceof AccountNotActiveError) throw new CardDecline('account_frozen');
    throw e;
  }
}

// ── §6.2 authorization request ────────────────────────────────────────────────────────────

async function handleAuthorizationRequest(
  m: AuthorizationRequestMessage,
  digest: Buffer,
  deps: NetworkDeps,
): Promise<NetworkResponse> {
  const card = await cardByToken({ query }, m.cardToken);
  if (card === undefined) return recordDecline(m, digest, null, 'card_not_found');

  const amount = m.amountCents;
  const risk = await assessRisk(deps, card, m, preCheck(card, amount, m.currency, m.merchantMcc, amount));
  try {
    return await withTransaction(
      async (tx) => {
        if (!(await claimEvent(tx, m, digest, card.id))) return alreadyAnswered(tx, m, digest);

        // The network re-asking about an authorization it already asked about (a new event id
        // after a timeout) gets the first answer — never a second reservation.
        const { rows: prior } = await tx.query<AuthorizationRow>(
          `SELECT ${AUTH_COLUMNS} FROM card_authorizations WHERE card_id = $1 AND network_auth_id = $2`,
          [card.id, m.authorizationId],
        );
        if (prior[0] !== undefined) return settleOutcome(tx, m.eventId, outcomeOf(m.type, prior[0]));

        const locked = await lockCard(tx, card.id);
        if (locked === undefined) throw new Error('card vanished under lock');
        await gateInTx(tx, locked, { amountCents: amount, currency: m.currency, mcc: m.merchantMcc, totalCents: amount, risk });

        const authorizationId = newId('iau');
        const expiresAt = await holdExpiry(tx);
        const holdId = await reserve(tx, locked.wallet_account_id, amount, `${authorizationId}:1`, expiresAt);
        await tx.query(
          `INSERT INTO card_authorizations
             (id, card_id, user_id, wallet_account_id, network_auth_id, status, requested_cents,
              approved_cents, hold_id, hold_seq, merchant_name, merchant_mcc, merchant_country, expires_at)
           VALUES ($1, $2, $3, $4, $5, 'approved', $6, $6, $7, 1, $8, $9, $10, $11)`,
          [
            authorizationId,
            locked.id,
            locked.user_id,
            locked.wallet_account_id,
            m.authorizationId,
            amount,
            holdId,
            m.merchantName,
            m.merchantMcc,
            m.merchantCountry ?? null,
            expiresAt,
          ],
        );
        await enqueueEvent(tx, {
          type: 'card.authorization.approved',
          aggregateId: authorizationId,
          payload: {
            authorizationId,
            cardId: locked.id,
            userId: locked.user_id,
            amountCents: amount,
            merchantName: m.merchantName,
            merchantMcc: m.merchantMcc,
            holdId,
          },
        });
        return settleOutcome(tx, m.eventId, {
          type: m.type,
          approved: true,
          declineReason: null,
          authorizationId,
          approvedAmountCents: amount,
        });
      },
      { isolation: 'serializable' },
    );
  } catch (e) {
    if (e instanceof CardDecline) return recordDecline(m, digest, card, e.reason);
    throw e;
  }
}

function outcomeOf(type: 'authorization.request', row: AuthorizationRow): NetworkResponse {
  if (row.status === 'declined') {
    return {
      type,
      approved: false,
      declineReason: row.decline_reason ?? 'insufficient_funds',
      authorizationId: row.id,
      approvedAmountCents: 0,
    };
  }
  return { type, approved: true, declineReason: null, authorizationId: row.id, approvedAmountCents: Number(row.approved_cents) };
}

/**
 * Plan D7 — the second transaction of a decline. Everything the deciding transaction wrote was
 * rolled back; this records the answer so a redelivery gets it, and (for a request on a known
 * card with a storable amount) a `declined` authorization row for the cardholder's view.
 */
async function recordDecline(
  m: AuthorizationRequestMessage | IncrementalAuthorizationMessage,
  digest: Buffer,
  card: CardRow | null,
  reason: DeclineReason,
): Promise<NetworkResponse> {
  return withTransaction(
    async (tx) => {
      if (!(await claimEvent(tx, m, digest, card?.id ?? null))) return alreadyAnswered(tx, m, digest);
      let authorizationId: string | null = null;
      if (m.type === 'authorization.request' && card !== null && reason !== 'invalid_amount') {
        const id = newId('iau');
        const inserted = await tx.query<{ id: string }>(
          `INSERT INTO card_authorizations
             (id, card_id, user_id, wallet_account_id, network_auth_id, status, decline_reason,
              requested_cents, approved_cents, merchant_name, merchant_mcc, merchant_country, closed_at)
           VALUES ($1, $2, $3, $4, $5, 'declined', $6, $7, 0, $8, $9, $10, NULL)
           ON CONFLICT (card_id, network_auth_id) DO NOTHING
           RETURNING id`,
          [id, card.id, card.user_id, card.wallet_account_id, m.authorizationId, reason, m.amountCents,
            m.merchantName, m.merchantMcc, m.merchantCountry ?? null],
        );
        if (inserted.rows[0] === undefined) {
          // A concurrent copy under another event id decided this authorization first.
          const { rows } = await tx.query<AuthorizationRow>(
            `SELECT ${AUTH_COLUMNS} FROM card_authorizations WHERE card_id = $1 AND network_auth_id = $2`,
            [card.id, m.authorizationId],
          );
          const winner = rows[0];
          if (winner === undefined) throw new Error('declined authorization conflicted with no visible row');
          return settleOutcome(tx, m.eventId, outcomeOf('authorization.request', winner));
        }
        authorizationId = id;
        await enqueueEvent(tx, {
          type: 'card.authorization.declined',
          aggregateId: id,
          payload: {
            authorizationId: id,
            cardId: card.id,
            userId: card.user_id,
            amountCents: m.amountCents,
            reason,
            merchantName: m.merchantName,
          },
        });
      } else if (m.type === 'authorization.incremental' && card !== null) {
        const { rows } = await tx.query<{ id: string; approved_cents: string }>(
          `SELECT id, approved_cents::text AS approved_cents FROM card_authorizations
            WHERE card_id = $1 AND network_auth_id = $2`,
          [card.id, m.authorizationId],
        );
        authorizationId = rows[0]?.id ?? null;
        return settleOutcome(tx, m.eventId, {
          type: m.type,
          approved: false,
          declineReason: reason,
          authorizationId,
          approvedAmountCents: Number(rows[0]?.approved_cents ?? 0),
        });
      }
      return settleOutcome(tx, m.eventId, {
        type: m.type,
        approved: false,
        declineReason: reason,
        authorizationId,
        approvedAmountCents: 0,
      });
    },
    { isolation: 'serializable' },
  );
}

// ── §6.4 incremental authorization ────────────────────────────────────────────────────────

async function handleIncrement(
  m: IncrementalAuthorizationMessage,
  digest: Buffer,
  deps: NetworkDeps,
): Promise<NetworkResponse> {
  const card = await cardByToken({ query }, m.cardToken);
  if (card === undefined) return recordDecline(m, digest, null, 'card_not_found');
  const { rows: current } = await query<AuthorizationRow>(
    `SELECT ${AUTH_COLUMNS} FROM card_authorizations WHERE card_id = $1 AND network_auth_id = $2`,
    [card.id, m.authorizationId],
  );
  const before = current[0];
  const total = before === undefined ? m.amountCents : Number(before.approved_cents) + m.amountCents;
  const mcc = before?.merchant_mcc.trim() ?? '0000';
  const risk = await assessRisk(deps, card, m, preCheck(card, m.amountCents, m.currency, mcc, total));
  try {
    return await withTransaction(
      async (tx) => {
        if (!(await claimEvent(tx, m, digest, card.id))) return alreadyAnswered(tx, m, digest);
        const locked = await lockCard(tx, card.id);
        if (locked === undefined) throw new Error('card vanished under lock');
        const auth = await lockAuthorization(tx, card.id, m.authorizationId);
        if (auth === undefined || auth.status !== 'approved' || auth.hold_id === null) {
          throw new CardDecline('authorization_not_open');
        }
        if (!(await stillValid(tx, auth.expires_at))) throw new CardDecline('authorization_not_open');
        const newTotal = Number(auth.approved_cents) + m.amountCents;
        await gateInTx(tx, locked, {
          amountCents: m.amountCents,
          currency: m.currency,
          mcc: auth.merchant_mcc.trim(),
          totalCents: newTotal,
          risk,
        });

        // §6.4: release, then re-reserve the NEW open remainder. If that is unaffordable the
        // CardDecline rolls back the release too — the original reservation survives intact.
        const remaining = newTotal - Number(auth.captured_cents);
        await releaseHold(tx, auth.hold_id, 'card_authorization_incremented');
        const seq = auth.hold_seq + 1;
        const holdId = await reserve(tx, auth.wallet_account_id, remaining, `${auth.id}:${seq}`, auth.expires_at as Date);
        await tx.query(
          `UPDATE card_authorizations
              SET approved_cents = $2, hold_id = $3, hold_seq = $4, updated_at = now()
            WHERE id = $1`,
          [auth.id, newTotal, holdId, seq],
        );
        await enqueueEvent(tx, {
          type: 'card.authorization.incremented',
          aggregateId: auth.id,
          payload: {
            authorizationId: auth.id,
            cardId: card.id,
            userId: card.user_id,
            incrementCents: m.amountCents,
            approvedAmountCents: newTotal,
          },
        });
        return settleOutcome(tx, m.eventId, {
          type: m.type,
          approved: true,
          declineReason: null,
          authorizationId: auth.id,
          approvedAmountCents: newTotal,
        });
      },
      { isolation: 'serializable' },
    );
  } catch (e) {
    if (e instanceof CardDecline) return recordDecline(m, digest, card, e.reason);
    throw e;
  }
}

/**
 * Re-reserve an authorization's open remainder (§6.4) after a reversal or clearing — paths
 * that are obligations, so this never fails them. A wallet frozen since the purchase cannot
 * take a new pending debit (10's freeze blocks plain debits, pending ones included), and one
 * pushed below zero by a platform correction cannot afford it: either way the remainder goes
 * unreserved and the authorization closes. A later clearing is then a force capture, whose
 * shortfall suspense fronts.
 */
async function rereserve(tx: Tx, auth: AuthorizationRow, remaining: number): Promise<{ holdId: string; seq: number } | null> {
  const seq = auth.hold_seq + 1;
  try {
    const hold = await placeHold(tx, {
      accountId: auth.wallet_account_id,
      amountCents: Money.fromCents(remaining),
      sagaId: `${auth.id}:${seq}`,
      expiresAt: auth.expires_at as Date,
    });
    return { holdId: hold.id, seq };
  } catch (e) {
    if (e instanceof AccountNotActiveError || e instanceof InsufficientFundsError) return null;
    throw e;
  }
}

// ── §6.6 reversal ─────────────────────────────────────────────────────────────────────────

async function handleReversal(m: ReversalMessage, digest: Buffer): Promise<NetworkResponse> {
  return asObligation(() => withTransaction(
    async (tx) => {
      const card = await cardByToken(tx, m.cardToken);
      if (!(await claimEvent(tx, m, digest, card?.id ?? null))) return alreadyAnswered(tx, m, digest);
      const ignored: NetworkResponse = { type: m.type, received: true, outcome: 'ignored', cardTransactionId: null };
      if (card === undefined) return settleOutcome(tx, m.eventId, ignored);
      const auth = await lockAuthorization(tx, card.id, m.authorizationId);
      if (auth === undefined || auth.status !== 'approved' || auth.hold_id === null) {
        return settleOutcome(tx, m.eventId, ignored);
      }
      // Releasing a hold writes ledger legs, which 13's guard refuses outside 'full': defer the
      // whole message (503) so the processor redelivers it once the system recovers.
      await deferIfDegraded(tx);
      const captured = Number(auth.captured_cents);
      const remaining = Number(auth.approved_cents) - captured;
      const amount = m.amountCents ?? remaining;
      await releaseHold(tx, auth.hold_id, 'card_authorization_reversed');

      let partial = amount < remaining && (await stillValid(tx, auth.expires_at));
      let next: { holdId: string; seq: number } | null = null;
      if (partial) {
        next = await rereserve(tx, auth, remaining - amount);
        partial = next !== null;
      }
      if (partial && next !== null) {
        await tx.query(
          `UPDATE card_authorizations
              SET approved_cents = approved_cents - $2, hold_id = $3, hold_seq = $4, updated_at = now()
            WHERE id = $1`,
          [auth.id, amount, next.holdId, next.seq],
        );
      } else {
        await tx.query(
          `UPDATE card_authorizations
              SET status = $2, closed_at = now(), updated_at = now()
            WHERE id = $1`,
          [auth.id, captured > 0 ? 'closed' : 'reversed'],
        );
      }
      await enqueueEvent(tx, {
        type: 'card.authorization.reversed',
        aggregateId: auth.id,
        payload: {
          authorizationId: auth.id,
          cardId: card.id,
          userId: card.user_id,
          releasedCents: partial ? amount : remaining,
          partial,
        },
      });
      return settleOutcome(tx, m.eventId, {
        type: m.type,
        received: true,
        outcome: partial ? 'partially_released' : 'released',
        cardTransactionId: null,
      });
    },
    { isolation: 'serializable' },
  ));
}

// ── §6.5 clearing ─────────────────────────────────────────────────────────────────────────

/** Clearings and refunds are obligations: degraded mode defers them (503), never declines. */
async function deferIfDegraded(tx: Tx): Promise<void> {
  if (await degraded(tx)) throw new SystemReadOnlyForCardsError();
}

async function postedAlready(tx: Tx, networkTxnId: string): Promise<string | null> {
  const { rows } = await tx.query<{ id: string }>(`SELECT id FROM card_transactions WHERE network_txn_id = $1`, [
    networkTxnId,
  ]);
  return rows[0]?.id ?? null;
}

function unknownCard(): AppError {
  // We cannot post for a card we never issued, and acknowledging would lose an obligation if
  // the token were merely corrupted: 422 escalates it on the processor's side.
  return new AppError({ code: 'card_not_found', httpStatus: 422, message: 'no card for this token' });
}

/** Translate 13's database guard (55006) into the deferral it means, for the race past §6.6's check. */
async function asObligation<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof TxRolledBack && (e.cause as { code?: string } | undefined)?.code === '55006') {
      throw new SystemReadOnlyForCardsError(e);
    }
    throw e;
  }
}

async function handleClearing(m: ClearingMessage, digest: Buffer): Promise<NetworkResponse> {
  return asObligation(() =>
    withTransaction(
      async (tx) => {
        const card = await cardByToken(tx, m.cardToken);
        if (card === undefined) throw unknownCard();
        if (!(await claimEvent(tx, m, digest, card.id))) return alreadyAnswered(tx, m, digest);
        const existing = await postedAlready(tx, m.clearingId);
        if (existing !== null) {
          return settleOutcome(tx, m.eventId, {
            type: m.type,
            received: true,
            outcome: 'duplicate_clearing',
            cardTransactionId: existing,
          });
        }
        await deferIfDegraded(tx);

        const auth = m.authorizationId === null ? undefined : await lockAuthorization(tx, card.id, m.authorizationId);
        const open = auth !== undefined && auth.status === 'approved' && auth.hold_id !== null;
        if (open) await releaseHold(tx, auth.hold_id as string, 'card_clearing');

        const posted = await postCardPurchase(tx, card, m, open ? auth : undefined, auth?.id ?? null);

        if (open) {
          const captured = Number(auth.captured_cents) + m.amountCents;
          const remaining = Number(auth.approved_cents) - captured;
          let next: { holdId: string; seq: number } | null = null;
          if (!m.final && remaining > 0 && (await stillValid(tx, auth.expires_at))) {
            next = await rereserve(tx, auth, remaining);
          }
          if (next !== null) {
            await tx.query(
              `UPDATE card_authorizations
                  SET captured_cents = $2, hold_id = $3, hold_seq = $4, updated_at = now()
                WHERE id = $1`,
              [auth.id, captured, next.holdId, next.seq],
            );
          } else {
            await tx.query(
              `UPDATE card_authorizations
                  SET captured_cents = $2, status = 'closed', closed_at = now(), updated_at = now()
                WHERE id = $1`,
              [auth.id, captured],
            );
          }
        }
        return settleOutcome(tx, m.eventId, {
          type: m.type,
          received: true,
          outcome: open ? 'captured' : 'force_captured',
          cardTransactionId: posted,
        });
      },
      { isolation: 'serializable' },
    ),
  );
}

/**
 * §6.5's posting: the wallet pays what it can, suspense fronts the rest, card_settlement is
 * owed the whole amount. One header, one card_transactions row, under a fresh ref_id that
 * carries ONLY these settled legs — which is what makes 09's family sum exact (plan D9).
 */
async function postCardPurchase(
  tx: Tx,
  card: CardRow,
  m: ClearingMessage,
  openAuth: AuthorizationRow | undefined,
  linkedAuthId: string | null,
): Promise<string> {
  const wallet = await walletFacts(tx, card.wallet_account_id);
  const split = splitClearing(m.amountCents, wallet);
  const refId = newId('ref');
  const legs: Leg[] = [];
  if (split.walletCents > 0) {
    legs.push({ accountId: card.wallet_account_id, direction: 'debit', amountCents: Money.fromCents(split.walletCents) });
  }
  if (split.suspenseCents > 0) {
    legs.push({ accountId: SUSPENSE, direction: 'debit', amountCents: Money.fromCents(split.suspenseCents) });
  }
  legs.push({ accountId: CARD_SETTLEMENT, direction: 'credit', amountCents: Money.fromCents(m.amountCents) });
  await postEntries(tx, { refId, legs });

  const txnId = newId('txn');
  await tx.query(
    `INSERT INTO transactions (id, type, status, initiator_id, counterparty_id, amount_cents, currency, ref_id, note)
     VALUES ($1, 'card_purchase', 'completed', $2, NULL, $3, 'USD', $4, $5)`,
    [txnId, card.user_id, m.amountCents, refId, m.merchantName],
  );
  const id = newId('ict');
  await tx.query(
    `INSERT INTO card_transactions
       (id, card_id, user_id, authorization_id, kind, network_txn_id, amount_cents, wallet_cents,
        suspense_cents, txn_id, ref_id, merchant_name, merchant_mcc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      id,
      card.id,
      card.user_id,
      linkedAuthId,
      openAuth !== undefined ? 'capture' : 'force_capture',
      m.clearingId,
      m.amountCents,
      split.walletCents,
      split.suspenseCents,
      txnId,
      refId,
      m.merchantName,
      m.merchantMcc,
    ],
  );
  await enqueueEvent(tx, {
    type: 'card.purchase.captured',
    aggregateId: id,
    payload: {
      txnId,
      refId,
      cardTransactionId: id,
      cardId: card.id,
      userId: card.user_id,
      authorizationId: linkedAuthId,
      amountCents: m.amountCents,
      suspenseCents: split.suspenseCents,
      merchantName: m.merchantName,
      forced: openAuth === undefined,
    },
  });
  if (split.suspenseCents > 0) {
    // A receivable operations must collect: the network was paid, the wallet could not cover it.
    await enqueueEvent(tx, {
      type: 'card.shortfall.recorded',
      aggregateId: id,
      payload: { txnId, refId, cardId: card.id, userId: card.user_id, amountCents: split.suspenseCents },
    });
  }
  return id;
}

// ── §6.5 refund ───────────────────────────────────────────────────────────────────────────

async function handleRefund(m: RefundMessage, digest: Buffer): Promise<NetworkResponse> {
  return asObligation(() =>
    withTransaction(
      async (tx) => {
        const card = await cardByToken(tx, m.cardToken);
        if (card === undefined) throw unknownCard();
        if (!(await claimEvent(tx, m, digest, card.id))) return alreadyAnswered(tx, m, digest);
        const existing = await postedAlready(tx, m.refundId);
        if (existing !== null) {
          return settleOutcome(tx, m.eventId, {
            type: m.type,
            received: true,
            outcome: 'duplicate_refund',
            cardTransactionId: existing,
          });
        }
        await deferIfDegraded(tx);

        // A frozen wallet still takes credits (10's freeze blocks plain debits only); a closed
        // one takes nothing, so the money waits in suspense for operations to pay out.
        const wallet = await walletFacts(tx, card.wallet_account_id);
        const toWallet = wallet.status !== 'closed';
        const refId = newId('ref');
        const amount = Money.fromCents(m.amountCents);
        await postEntries(tx, {
          refId,
          legs: [
            { accountId: CARD_SETTLEMENT, direction: 'debit', amountCents: amount },
            { accountId: toWallet ? card.wallet_account_id : SUSPENSE, direction: 'credit', amountCents: amount },
          ],
        });
        const txnId = newId('txn');
        await tx.query(
          `INSERT INTO transactions (id, type, status, initiator_id, counterparty_id, amount_cents, currency, ref_id, note)
           VALUES ($1, 'refund', 'completed', $2, NULL, $3, 'USD', $4, $5)`,
          [txnId, card.user_id, m.amountCents, refId, m.merchantName],
        );
        let linkedAuthId: string | null = null;
        if (m.authorizationId != null) {
          const { rows } = await tx.query<{ id: string }>(
            `SELECT id FROM card_authorizations WHERE card_id = $1 AND network_auth_id = $2`,
            [card.id, m.authorizationId],
          );
          linkedAuthId = rows[0]?.id ?? null;
        }
        const id = newId('ict');
        await tx.query(
          `INSERT INTO card_transactions
             (id, card_id, user_id, authorization_id, kind, network_txn_id, amount_cents, wallet_cents,
              suspense_cents, txn_id, ref_id, merchant_name, merchant_mcc)
           VALUES ($1, $2, $3, $4, 'refund', $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            id,
            card.id,
            card.user_id,
            linkedAuthId,
            m.refundId,
            m.amountCents,
            toWallet ? m.amountCents : 0,
            toWallet ? 0 : m.amountCents,
            txnId,
            refId,
            m.merchantName,
            m.merchantMcc,
          ],
        );
        await enqueueEvent(tx, {
          type: toWallet ? 'card.refund.posted' : 'card.refund.unapplied',
          aggregateId: id,
          payload: {
            txnId,
            refId,
            cardTransactionId: id,
            cardId: card.id,
            userId: card.user_id,
            amountCents: m.amountCents,
            merchantName: m.merchantName,
          },
        });
        return settleOutcome(tx, m.eventId, { type: m.type, received: true, outcome: 'refunded', cardTransactionId: id });
      },
      { isolation: 'serializable' },
    ),
  );
}

// ── §6.6 expiry ───────────────────────────────────────────────────────────────────────────

/**
 * Claims open authorizations past expiry with `FOR NO KEY UPDATE SKIP LOCKED`, then expires each in
 * its own transaction (one poison row cannot stall the batch). 02's hold sweeper may already
 * have released the hold: `releaseHold` is idempotent, and the authorization still closes.
 * Callers wrap this in `runWithContext` — `enqueueEvent` needs a correlation id.
 */
export async function expireCardAuthorizations(limit = 100): Promise<number> {
  const ids = await withTransaction(
    async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `SELECT id FROM card_authorizations
          WHERE status = 'approved' AND expires_at < now()
          ORDER BY expires_at
          LIMIT $1
            FOR NO KEY UPDATE SKIP LOCKED`,
        [limit],
      );
      return rows.map((r) => r.id);
    },
    { isolation: 'serializable' },
  );
  let expired = 0;
  for (const id of ids) {
    try {
      const done = await withTransaction(
        async (tx) => {
          const { rows } = await tx.query<AuthorizationRow>(
            `SELECT ${AUTH_COLUMNS} FROM card_authorizations WHERE id = $1 FOR NO KEY UPDATE`,
            [id],
          );
          const auth = rows[0];
          if (auth === undefined || auth.status !== 'approved' || auth.hold_id === null) return false;
          if (await stillValid(tx, auth.expires_at)) return false;
          await releaseHold(tx, auth.hold_id, 'card_authorization_expired');
          await tx.query(
            `UPDATE card_authorizations
                SET status = 'expired', closed_at = now(), updated_at = now()
              WHERE id = $1`,
            [id],
          );
          await enqueueEvent(tx, {
            type: 'card.authorization.expired',
            aggregateId: id,
            payload: {
              authorizationId: id,
              cardId: auth.card_id,
              userId: auth.user_id,
              releasedCents: Number(auth.approved_cents) - Number(auth.captured_cents),
            },
          });
          return true;
        },
        { isolation: 'serializable' },
      );
      if (done) expired += 1;
    } catch (err) {
      log.error({ err, authorizationId: id }, 'card authorization expiry failed');
    }
  }
  return expired;
}
