/** Split 14 test fixtures: cardholders funded THROUGH THE LEDGER, cards, and the network side. */
import type { Principal } from '@app/auth';
import { Money, newId, runWithContext } from '@app/core';
import { SerializationFailure, withTransaction } from '@app/db';
import { allowAllRiskGate, ensureChartOfAccounts, postEntries, type RiskGate } from '@app/ledger';
import type { TestDb } from '@app/test-support';
import { issueCard } from '../src/cards.ts';
import { receiveNetworkMessage } from '../src/network.ts';
import type { SignedNetworkMessage } from '../src/network-driver.ts';
import { SimulatedCardIssuingProcessor } from '../src/processor.ts';
import type { Card, CardForm, NetworkResponse } from '../src/types.ts';

export const FUNDING_CLEARING = 'acc_funding_clearing_usd';

export function withCtx<T>(fn: () => Promise<T>): Promise<T> {
  return runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);
}

export interface Cardholder {
  userId: string;
  walletId: string;
  principal: Principal;
}

/** A KYC-approved user with a USD wallet holding `balance` cents, posted from funding_clearing. */
export async function cardholder(db: TestDb, balance = 0, kyc: 'approved' | 'pending' = 'approved'): Promise<Cardholder> {
  await ensureChartOfAccounts(db.pool);
  const userId = newId('usr');
  await db.pool.query(`INSERT INTO users (id, handle) VALUES ($1, $2)`, [
    userId,
    `ch${userId.slice(4, 14)}`,
  ]);
  await db.pool.query(
    `INSERT INTO kyc_profiles (subject_id, subject_type, status, decided_at, screened_list_version, screened_at)
     VALUES ($1, 'user', $2, now(), 'log-v1', now())`,
    [userId, kyc],
  );
  const walletId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [walletId, userId],
  );
  if (balance > 0) await fund(walletId, balance);
  return { userId, walletId, principal: { userId, scopes: ['wallet:read', 'wallet:write'] } };
}

export async function fund(walletId: string, cents: number): Promise<void> {
  await withCtx(() =>
    withTransaction(
      (tx) =>
        postEntries(tx, {
          refId: newId('ref'),
          legs: [
            { accountId: FUNDING_CLEARING, direction: 'debit', amountCents: Money.fromCents(cents) },
            { accountId: walletId, direction: 'credit', amountCents: Money.fromCents(cents) },
          ],
        }),
      { isolation: 'serializable' },
    ),
  );
}

/** Issues through the real path and returns the card plus its processor token (tests only). */
export async function issued(
  db: TestDb,
  holder: Cardholder,
  form: CardForm = 'virtual',
  processor = new SimulatedCardIssuingProcessor(),
): Promise<{ card: Card; token: string }> {
  const card = await withCtx(() => issueCard(holder.principal, { form }, { processor }));
  const { rows } = await db.pool.query<{ processor_token: string }>(
    `SELECT processor_token FROM cards WHERE id = $1`,
    [card.id],
  );
  const token = rows[0]?.processor_token;
  if (token === undefined) throw new Error('issued card has no token');
  return { card, token };
}

export function deliver(
  signed: SignedNetworkMessage,
  riskGate: RiskGate = allowAllRiskGate,
): Promise<NetworkResponse> {
  return withCtx(() =>
    receiveNetworkMessage({ rawBody: signed.rawBody, signatureHeader: signed.signatureHeader }, { riskGate }),
  );
}

/**
 * The processor's side of a 503 (§8 #1): redeliver the SAME bytes. Used by the burst tests,
 * where a message that lost every serialization retry must still get exactly one decision.
 */
export async function deliverAsNetwork(
  signed: SignedNetworkMessage,
  riskGate: RiskGate = allowAllRiskGate,
): Promise<{ response: NetworkResponse; retries: number }> {
  for (let retries = 0; ; retries += 1) {
    try {
      return { response: await deliver(signed, riskGate), retries };
    } catch (e) {
      if (!(e instanceof SerializationFailure) || retries >= 20) throw e;
    }
  }
}

/** Narrowing helpers so assertions read as the spec's vocabulary. */
export function decision(r: NetworkResponse): { approved: boolean; reason: string | null; authorizationId: string | null; amount: number } {
  if (!('approved' in r)) throw new Error(`not an authorization response: ${JSON.stringify(r)}`);
  return { approved: r.approved, reason: r.declineReason, authorizationId: r.authorizationId, amount: r.approvedAmountCents };
}

export function receipt(r: NetworkResponse): { outcome: string; cardTransactionId: string | null } {
  if (!('received' in r)) throw new Error(`not a receipt: ${JSON.stringify(r)}`);
  return { outcome: r.outcome, cardTransactionId: r.cardTransactionId };
}

export interface WalletState {
  balance: number;
  pending: number;
  available: number;
  status: string;
}

export async function wallet(db: TestDb, walletId: string): Promise<WalletState> {
  const { rows } = await db.pool.query<{ balance_cents: string; pending_cents: string; status: string }>(
    `SELECT balance_cents::text AS balance_cents, pending_cents::text AS pending_cents, status
       FROM accounts WHERE id = $1`,
    [walletId],
  );
  const r = rows[0];
  if (r === undefined) throw new Error(`no wallet ${walletId}`);
  const balance = Number(r.balance_cents);
  const pending = Number(r.pending_cents);
  return { balance, pending, available: balance + Math.min(pending, 0), status: r.status };
}

export async function balanceOf(db: TestDb, accountId: string): Promise<number> {
  const { rows } = await db.pool.query<{ b: string }>(`SELECT balance_cents::text AS b FROM accounts WHERE id = $1`, [
    accountId,
  ]);
  return Number(rows[0]?.b ?? 0);
}

export async function authorizationRow(
  db: TestDb,
  id: string,
): Promise<{ status: string; approved: number; captured: number; holdId: string | null; holdSeq: number; declineReason: string | null }> {
  const { rows } = await db.pool.query<{
    status: string;
    approved_cents: string;
    captured_cents: string;
    hold_id: string | null;
    hold_seq: number;
    decline_reason: string | null;
  }>(
    `SELECT status, approved_cents::text AS approved_cents, captured_cents::text AS captured_cents,
            hold_id, hold_seq, decline_reason
       FROM card_authorizations WHERE id = $1`,
    [id],
  );
  const r = rows[0];
  if (r === undefined) throw new Error(`no authorization ${id}`);
  return {
    status: r.status,
    approved: Number(r.approved_cents),
    captured: Number(r.captured_cents),
    holdId: r.hold_id,
    holdSeq: r.hold_seq,
    declineReason: r.decline_reason,
  };
}

/** Pending holds on a wallet — §6.4's "one live reservation" is asserted against this. */
export async function pendingHolds(db: TestDb, walletId: string): Promise<Array<{ id: string; amount: number; sagaId: string }>> {
  const { rows } = await db.pool.query<{ id: string; amount_cents: string; saga_id: string }>(
    `SELECT id, amount_cents::text AS amount_cents, saga_id FROM holds
      WHERE account_id = $1 AND state = 'pending' ORDER BY created_at`,
    [walletId],
  );
  return rows.map((r) => ({ id: r.id, amount: Number(r.amount_cents), sagaId: r.saga_id }));
}

export async function setMode(db: TestDb, mode: 'full' | 'read_only'): Promise<void> {
  await db.pool.query(
    `INSERT INTO ops_degradation_mode (id, mode, reason, actor_id)
     VALUES (1, $1, 'split 14 test', 'system')
     ON CONFLICT (id) DO UPDATE SET mode = EXCLUDED.mode`,
    [mode],
  );
}

export async function countRows(db: TestDb, table: string): Promise<number> {
  const { rows } = await db.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`);
  return Number(rows[0]?.n ?? 0);
}

export const blockingRiskGate: RiskGate = { assess: async () => ({ decision: 'block', reason: 'test' }) };
export const throwingRiskGate: RiskGate = {
  assess: async () => {
    throw new Error('risk engine down');
  },
};
