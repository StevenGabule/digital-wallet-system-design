/** Split 16 test fixtures: card purchases through 14's driver, cardholder disputes, agents. */
import type { Principal } from '@app/auth';
import { newId } from '@app/core';
import { type Tx, withTransaction } from '@app/db';
import { openCustomerDispute, type Dispute } from '@app/support-ops';
import type { TestDb } from '@app/test-support';
import { expect } from 'vitest';
import { IssuingNetworkDriver, networkId } from '../src/network-driver.ts';
import { SimulatedCardIssuingProcessor } from '../src/processor.ts';
import { type Cardholder, decision, deliver, receipt, withCtx } from './helpers.ts';

export const network = new IssuingNetworkDriver();

export const inTx = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
  withCtx(() => withTransaction(fn, { isolation: 'serializable' }));

/** An agent principal (10 §6.10: ^agt_) holding every support scope these routes use. */
export function agent(): Principal {
  return {
    userId: newId('agt'),
    scopes: ['support:dispute:read', 'support:dispute:write', 'support:reversal:request', 'support:reversal:approve'],
  };
}

export function chargebackDeps(): { processor: SimulatedCardIssuingProcessor } {
  return { processor: new SimulatedCardIssuingProcessor() };
}

export interface Purchase {
  /** card_transactions.id of the capture. */
  captureId: string;
  refId: string;
  networkTxnId: string;
  /** The network's authorization id, or null for a force capture. */
  networkAuthId: string | null;
  amountCents: number;
}

/** Authorize then clear `amountCents` at `merchantName`; or force-capture when `forced`. */
export async function purchase(
  db: TestDb,
  token: string,
  amountCents: number,
  opts: { forced?: boolean; merchantName?: string; authorizeCents?: number; final?: boolean } = {},
): Promise<Purchase> {
  const merchantName = opts.merchantName ?? 'BLUE BOTTLE COFFEE';
  let networkAuthId: string | null = null;
  if (opts.forced !== true) {
    networkAuthId = networkId('nau');
    const d = decision(
      await deliver(
        await network.authorize(token, { amountCents: opts.authorizeCents ?? amountCents, authorizationId: networkAuthId, merchantName }),
      ),
    );
    expect(d.approved).toBe(true);
  }
  const clearingId = networkId('ncl');
  const r = receipt(
    await deliver(
      await network.clear(token, {
        authorizationId: networkAuthId,
        amountCents,
        clearingId,
        merchantName,
        ...(opts.final !== undefined ? { final: opts.final } : {}),
      }),
    ),
  );
  expect(['captured', 'force_captured']).toContain(r.outcome);
  const { rows } = await db.pool.query<{ ref_id: string }>(`SELECT ref_id FROM card_transactions WHERE id = $1`, [
    r.cardTransactionId,
  ]);
  return {
    captureId: r.cardTransactionId as string,
    refId: rows[0]?.ref_id as string,
    networkTxnId: clearingId,
    networkAuthId,
    amountCents,
  };
}

/** A second clearing against an open authorization (a split shipment). */
export async function clearMore(db: TestDb, token: string, networkAuthId: string, amountCents: number, final = true): Promise<Purchase> {
  const clearingId = networkId('ncl');
  const r = receipt(await deliver(await network.clear(token, { authorizationId: networkAuthId, amountCents, clearingId, final })));
  const { rows } = await db.pool.query<{ ref_id: string }>(`SELECT ref_id FROM card_transactions WHERE id = $1`, [
    r.cardTransactionId,
  ]);
  return { captureId: r.cardTransactionId as string, refId: rows[0]?.ref_id as string, networkTxnId: clearingId, networkAuthId, amountCents };
}

export async function refund(
  token: string,
  amountCents: number,
  opts: { networkAuthId?: string | null; merchantName?: string } = {},
): Promise<string> {
  const r = receipt(
    await deliver(
      await network.refund(token, {
        amountCents,
        authorizationId: opts.networkAuthId ?? null,
        ...(opts.merchantName !== undefined ? { merchantName: opts.merchantName } : {}),
      }),
    ),
  );
  expect(r.outcome).toBe('refunded');
  return r.cardTransactionId as string;
}

export async function cardholderDispute(holder: Cardholder, refId: string): Promise<Dispute> {
  const { dispute } = await inTx((tx) =>
    openCustomerDispute(tx, holder.principal, { refId, reasonCode: 'unauthorized' }),
  );
  return dispute;
}

export async function chargebackRow(db: TestDb, id: string): Promise<Record<string, unknown>> {
  const { rows } = await db.pool.query(`SELECT * FROM card_chargebacks WHERE id = $1`, [id]);
  return rows[0] as Record<string, unknown>;
}

export async function disputeRow(db: TestDb, id: string): Promise<{ status: string; resolution: string | null; network_case_id: string | null; respond_by_at: Date | null }> {
  const { rows } = await db.pool.query<{ status: string; resolution: string | null; network_case_id: string | null; respond_by_at: Date | null }>(
    `SELECT status::text AS status, resolution::text AS resolution, network_case_id, respond_by_at FROM disputes WHERE id = $1`,
    [id],
  );
  return rows[0] as { status: string; resolution: string | null; network_case_id: string | null; respond_by_at: Date | null };
}

export async function events(db: TestDb, type: string): Promise<Record<string, unknown>[]> {
  const { rows } = await db.pool.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM outbox_events WHERE type = $1 ORDER BY seq`,
    [type],
  );
  return rows.map((r) => r.payload);
}

/** The legs a card movement posted, as (account, direction, cents), sorted for comparison. */
export async function legsOf(db: TestDb, cardTxnId: string): Promise<Array<[string, string, number]>> {
  const { rows } = await db.pool.query<{ account_id: string; direction: string; amount_cents: string }>(
    `SELECT e.account_id, e.direction, e.amount_cents::text AS amount_cents
       FROM ledger_entries e JOIN card_transactions ct ON ct.ref_id = e.ref_id
      WHERE ct.id = $1`,
    [cardTxnId],
  );
  return sortLegs(rows.map((r) => [r.account_id, r.direction, Number(r.amount_cents)]));
}

/** One order for expected and actual legs, independent of the database collation. */
export function sortLegs(legs: Array<[string, string, number]>): Array<[string, string, number]> {
  const key = (l: [string, string, number]): string => `${l[0]}|${l[1]}`;
  return [...legs].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

export async function auditAfter(db: TestDb, action: string, subjectId: string): Promise<Record<string, unknown>> {
  const { rows } = await db.pool.query<{ after_json: Record<string, unknown> }>(
    `SELECT after_json FROM audit.support_actions WHERE action = $1 AND subject_id = $2 ORDER BY id DESC LIMIT 1`,
    [action, subjectId],
  );
  return rows[0]?.after_json as Record<string, unknown>;
}
