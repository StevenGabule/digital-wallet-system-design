/** Shared fixtures for 11's integration suites. */
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getConfig, s3 } from '@app/config';
import { newId, runWithContext, type Money } from '@app/core';
import { SerializationFailure, withTransaction, type Tx } from '@app/db';
import { postEntries } from '@app/ledger';
import type { TestDb } from '@app/test-support';
import { recordExpectation } from '../src/expectations.ts';

export const run = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

/**
 * One bounded re-attempt on exhaustion — SOUND HERE and only here, because `inTx` is by
 * construction exactly one `withTransaction`: exhaustion means nothing committed. `run()`
 * must never retry — it wraps multi-transaction pipelines (ingestSettlementFile commits a
 * run row in its first transaction), and a blanket re-run collides with the survivor
 * (observed as RunInProgress before this was scoped down).
 */
export const inTx = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
  const attempt = (): Promise<T> => run(() => withTransaction(fn, { isolation: 'serializable' }));
  try {
    return await attempt();
  } catch (e) {
    if (!(e instanceof SerializationFailure)) throw e;
    return attempt();
  }
};

let traceSeq = 100;
export const nextTrace = (): string => `09100001000${String((traceSeq += 1)).padStart(4, '0')}`;

export interface PendingMovement {
  userId: string;
  walletId: string;
  refId: string;
  expectationId: string;
  trace: string;
  fsId: string;
  amount: number;
}

/** A topup at 05's post_pending stage: pending pair + expectation, one transaction —
 * exactly the rows the matcher works against. */
export async function pendingTopup(
  db: TestDb,
  over: { amount?: number; trace?: string | null; expectedBy?: Date; rail?: 'bank_ach' | 'card_network' } = {},
): Promise<PendingMovement> {
  const userId = newId('usr');
  const walletId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [walletId, userId],
  );
  const refId = newId('ref');
  const amount = over.amount ?? 10_000;
  const trace = over.trace === null ? null : over.trace ?? nextTrace();
  const fsId = `fs_${newId('usr').slice(4)}${newId('usr').slice(4, 14)}`;
  const { expectationId } = await inTx(async (tx) => {
    await postEntries(tx, {
      refId,
      legs: [
        { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: amount as Money, state: 'pending_settlement' },
        { accountId: walletId, direction: 'credit', amountCents: amount as Money, state: 'pending_settlement' },
      ],
    });
    return recordExpectation(tx, {
      refId,
      clearingAccountId: 'acc_funding_clearing_usd',
      rail: over.rail ?? 'bank_ach',
      direction: 'inbound',
      amountCents: amount as Money,
      counterpartyRef: fsId,
      railReference: trace ?? undefined,
      expectedBy: over.expectedBy ?? new Date(Date.now() + 4 * 86_400_000),
    });
  });
  return { userId, walletId, refId, expectationId, trace: trace ?? '', fsId, amount };
}

// ── file builders over 04's real formats ────────────────────────────────────────────────────

export const ACH_HEADER =
  'business_date,rail_op_id,trace_number,direction,sec_code,transaction_code,amount_cents,' +
  'effective_date,settlement_date,status,funding_source_id,account_last4,rdfi_routing,' +
  'company_entry_description,ref_id';

export function achRow(over: {
  trace: string; amount: number; direction?: 'debit' | 'credit'; status?: string;
  fs?: string; date?: string;
}): string {
  const date = over.date ?? '2026-07-31';
  const direction = over.direction ?? 'debit';
  return [
    date, `rop_${over.trace.slice(-8)}`, over.trace, direction, 'WEB',
    direction === 'debit' ? '27' : '22', String(over.amount), date, date,
    over.status ?? 'settled', over.fs ?? 'fs_test', '1234', '091000019', 'WALLET', '',
  ].join(',');
}

export function achFile(rows: string[]): Buffer {
  const total = (d: string): number =>
    rows.filter((r) => r.split(',')[3] === d).reduce((a, r) => a + Number(r.split(',')[6]), 0);
  return Buffer.from(
    [ACH_HEADER, ...rows, `T,${rows.length},${total('debit')},${total('credit')}`].join('\n') + '\n',
  );
}

export const CARD_HEADER =
  'business_date,rail_op_id,network_reference_id,funding_source_id,card_brand,last4,record_type,' +
  'amount_cents,currency,auth_code,captured_at,settled_at,interchange_fee_cents,network_fee_cents,' +
  'net_settlement_cents,chargeback_reason_code,original_network_reference_id,ref_id';

export function cardSale(over: { nref: string; amount: number; ic?: number; nf?: number; fs?: string }): string {
  const ic = over.ic ?? 290;
  const nf = over.nf ?? 25;
  return [
    '2026-07-31', `rop_${over.nref.slice(-6)}`, over.nref, over.fs ?? 'fs_card', 'visa', '4242',
    'sale', String(over.amount), 'USD', 'AUTH01', '2026-07-29T10:00:00.000Z',
    '2026-07-31T02:00:00.000Z', String(ic), String(nf), String(over.amount - ic - nf), '', '', '',
  ].join(',');
}

export function cardFile(rows: string[]): Buffer {
  let sales = 0; let refunds = 0; let cbs = 0; let fees = 0;
  for (const r of rows) {
    const f = r.split(',');
    const amount = Number(f[7]);
    if (f[6] === 'sale') { sales += amount; fees += Number(f[12]) + Number(f[13]); }
    if (f[6] === 'refund') refunds += amount;
    if (f[6] === 'chargeback') cbs += amount;
  }
  return Buffer.from(
    [CARD_HEADER, ...rows, `T,${rows.length},${sales},${refunds},${cbs},${fees},${sales - refunds - cbs - fees}`].join('\n') + '\n',
  );
}

let keySeq = 0;
export async function uploadFile(
  bytes: Buffer, metadata?: Record<string, string>,
): Promise<{ bucket: string; key: string }> {
  const bucket = getConfig().rails.settlementBucket;
  const key = `test/recon/${process.pid}-${Date.now()}-${(keySeq += 1)}.csv`;
  await s3().send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, Metadata: metadata }));
  return { bucket, key };
}

export async function balances(db: TestDb, ids: string[]): Promise<Record<string, { balance: number; pending: number }>> {
  const { rows } = await db.pool.query<{ id: string; balance_cents: string; pending_cents: string }>(
    `SELECT id, balance_cents::text AS balance_cents, pending_cents::text AS pending_cents
       FROM accounts WHERE id = ANY($1) ORDER BY id`,
    [ids],
  );
  return Object.fromEntries(rows.map((r) => [r.id, { balance: Number(r.balance_cents), pending: Number(r.pending_cents) }]));
}

export const codeOf = (e: unknown): string =>
  (e as { code?: string }).code ?? String(e);
