/**
 * Split 16 (plan D11) — the two shapes a posted network movement takes, shared by 14's
 * clearing and refund handlers and by 16's chargeback and representment, so neither split
 * keeps a copy of the other's posting.
 *
 * Each call writes the ledger legs, one `transactions` header and one `card_transactions` row
 * under a fresh ref_id that carries only these legs, which is what keeps 09's family sum exact
 * (14 plan D9). Events stay with the callers: a representment must not look like a purchase.
 * `card.shortfall.recorded` means the same thing on every debit, so `recordShortfall` builds it,
 * and each caller emits it after its own event: 14's order (captured, then shortfall) holds.
 */
import { Money, newId } from '@app/core';
import type { Tx } from '@app/db';
import { type Leg, postEntries } from '@app/ledger';
import { enqueueEvent } from '@app/outbox';
import type { CardRow } from './repo.ts';
import { splitClearing } from './rules.ts';

export const CARD_SETTLEMENT = 'acc_card_settlement_usd';
export const SUSPENSE = 'acc_suspense_usd';

export interface WalletFacts {
  status: 'active' | 'frozen' | 'closed';
  availableCents: bigint;
}

/**
 * A PLAIN read — never `FOR UPDATE` here. Locking the wallet ahead of `postEntries` would take
 * it out of sorted order against a concurrent refund (card_settlement < wallet). If the row
 * changes after this snapshot, postEntries' own lock raises 40001 and the whole decision
 * re-runs on fresh numbers.
 */
export async function walletFacts(tx: Tx, walletId: string): Promise<WalletFacts> {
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

export type MovementCard = Pick<CardRow, 'id' | 'user_id' | 'wallet_account_id'>;

export interface NetworkMovement {
  /** Unique across `card_transactions`: the duplicate backstop for every network message. */
  readonly networkTxnId: string;
  readonly amountCents: number;
  readonly merchantName: string;
  readonly merchantMcc: string;
  /** Our `card_authorizations.id`, or null when the movement links to none. */
  readonly authorizationId: string | null;
}

export interface PostedMovement {
  /** The `card_transactions` id. */
  readonly id: string;
  readonly txnId: string;
  readonly refId: string;
  readonly walletCents: number;
  readonly suspenseCents: number;
}

export type DebitKind = 'capture' | 'force_capture' | 'representment';
export type CreditKind = 'refund' | 'chargeback';

const HEADER_TYPE = {
  capture: 'card_purchase',
  force_capture: 'card_purchase',
  representment: 'card_representment',
  refund: 'refund',
  chargeback: 'card_chargeback',
} as const satisfies Record<DebitKind | CreditKind, string>;

/**
 * 14 §6.5's debit, which 16 §6.5 reuses for a representment: the wallet pays what it can,
 * suspense fronts the rest, card_settlement is owed the whole amount.
 *
 * `walletCapCents` bounds the wallet's share (16 §6.5: a representment never takes back more than
 * the chargeback credited). Whatever the cap leaves goes to suspense with the rest.
 */
export async function postNetworkDebit(
  tx: Tx,
  card: MovementCard,
  kind: DebitKind,
  mv: NetworkMovement,
  opts: { walletCapCents?: number } = {},
): Promise<PostedMovement> {
  const wallet = await walletFacts(tx, card.wallet_account_id);
  const walletable = opts.walletCapCents === undefined ? mv.amountCents : Math.min(mv.amountCents, opts.walletCapCents);
  const walletCents = splitClearing(walletable, wallet).walletCents;
  const suspenseCents = mv.amountCents - walletCents;
  const legs: Leg[] = [];
  if (walletCents > 0) {
    legs.push({ accountId: card.wallet_account_id, direction: 'debit', amountCents: Money.fromCents(walletCents) });
  }
  if (suspenseCents > 0) {
    legs.push({ accountId: SUSPENSE, direction: 'debit', amountCents: Money.fromCents(suspenseCents) });
  }
  legs.push({ accountId: CARD_SETTLEMENT, direction: 'credit', amountCents: Money.fromCents(mv.amountCents) });
  return writeMovement(tx, card, kind, mv, legs, walletCents, suspenseCents);
}

/**
 * After a debit, a receivable operations must collect: the network was paid, the wallet could
 * not cover it. Callers emit it after their own event; nothing is emitted when suspense fronted 0.
 */
export async function recordShortfall(tx: Tx, card: MovementCard, posted: PostedMovement): Promise<void> {
  if (posted.suspenseCents <= 0) return;
  await enqueueEvent(tx, {
    type: 'card.shortfall.recorded',
    aggregateId: posted.id,
    payload: {
      txnId: posted.txnId,
      refId: posted.refId,
      cardId: card.id,
      userId: card.user_id,
      amountCents: posted.suspenseCents,
    },
  });
}

export interface PostedCredit extends PostedMovement {
  /** The share meant for the wallet that went to suspense because the wallet is closed. */
  readonly unappliedCents: number;
}

/**
 * The network paying the cardholder back: 14 §6.5's refund and 16 §6.4's chargeback.
 *
 * `receivableCents` is what suspense fronted on the purchase being charged back. The credit
 * cancels that receivable first and returns only the rest as cash (16 §6.4); a refund passes 0.
 * The wallet share follows 14's refund rule: a frozen wallet takes credits (10's freeze blocks
 * plain debits only), a closed one takes nothing, so its share waits in suspense for
 * operations to pay out.
 */
export async function postNetworkCredit(
  tx: Tx,
  card: MovementCard,
  kind: CreditKind,
  mv: NetworkMovement,
  receivableCents = 0,
): Promise<PostedCredit> {
  const cancelled = Math.min(mv.amountCents, Math.max(0, receivableCents));
  const cash = mv.amountCents - cancelled;
  const wallet = await walletFacts(tx, card.wallet_account_id);
  const walletCents = wallet.status === 'closed' ? 0 : cash;
  const suspenseCents = mv.amountCents - walletCents;
  const legs: Leg[] = [
    { accountId: CARD_SETTLEMENT, direction: 'debit', amountCents: Money.fromCents(mv.amountCents) },
  ];
  if (suspenseCents > 0) {
    legs.push({ accountId: SUSPENSE, direction: 'credit', amountCents: Money.fromCents(suspenseCents) });
  }
  if (walletCents > 0) {
    legs.push({ accountId: card.wallet_account_id, direction: 'credit', amountCents: Money.fromCents(walletCents) });
  }
  const posted = await writeMovement(tx, card, kind, mv, legs, walletCents, suspenseCents);
  return { ...posted, unappliedCents: cash - walletCents };
}

async function writeMovement(
  tx: Tx,
  card: MovementCard,
  kind: DebitKind | CreditKind,
  mv: NetworkMovement,
  legs: Leg[],
  walletCents: number,
  suspenseCents: number,
): Promise<PostedMovement> {
  const refId = newId('ref');
  await postEntries(tx, { refId, legs });

  const txnId = newId('txn');
  await tx.query(
    `INSERT INTO transactions (id, type, status, initiator_id, counterparty_id, amount_cents, currency, ref_id, note)
     VALUES ($1, $2, 'completed', $3, NULL, $4, 'USD', $5, $6)`,
    [txnId, HEADER_TYPE[kind], card.user_id, mv.amountCents, refId, mv.merchantName],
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
      mv.authorizationId,
      kind,
      mv.networkTxnId,
      mv.amountCents,
      walletCents,
      suspenseCents,
      txnId,
      refId,
      mv.merchantName,
      mv.merchantMcc,
    ],
  );
  return { id, txnId, refId, walletCents, suspenseCents };
}
