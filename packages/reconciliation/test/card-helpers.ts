/**
 * Split 15 fixtures. Card spend is REAL: a funded cardholder, a card issued through 14's path,
 * and network messages through 14's signed webhook handler. The settlement report is then
 * rendered by 14's network simulator from the movements 14 actually posted, so every report
 * line names a `card_transactions` row that exists, unless a test perturbs it on purpose.
 */
import { PutObjectCommand } from '@aws-sdk/client-s3';
import {
  IssuingNetworkDriver, networkId, renderIssuerSettlementReport, simulatedInterchange,
  type IssuerSettlementLine,
} from '@app/cards';
import { getConfig, s3 } from '@app/config';
import type { TestDb } from '@app/test-support';
import { cardholder, deliver, issued, type Cardholder } from '../../cards/test/helpers.ts';
import { ingestSettlementFile, type IngestFaults } from '../src/ingest.ts';
import { ISSUER_REPORT_PREFIX, ISSUER_REPORT_SIGNATURE_META, signIssuerReport } from '../src/issuing.ts';
import type { IngestResult } from '../src/types.ts';
import { run, uploadFile } from './helpers.ts';

export const CARD_SETTLEMENT = 'acc_card_settlement_usd';
export const INTERCHANGE = 'acc_interchange_revenue_usd';
export const PAYOUT_CLEARING = 'acc_payout_clearing_usd';
export const SUSPENSE = 'acc_suspense_usd';

const network = new IssuingNetworkDriver();

export interface Spender {
  holder: Cardholder;
  token: string;
}

/** A user who can spend: funded wallet, one active virtual card. */
export async function spender(db: TestDb, balance = 200_000): Promise<Spender> {
  const holder = await cardholder(db, balance);
  const { token } = await issued(db, holder);
  return { holder, token };
}

/** A posted 14 movement, as the network knows it. */
export interface Movement {
  cardTxnId: string;
  networkTxnId: string;
  kind: 'capture' | 'force_capture' | 'refund' | 'chargeback' | 'representment';
  amountCents: number;
}

export async function movement(db: TestDb, networkTxnId: string): Promise<Movement> {
  const { rows } = await db.pool.query<{ id: string; kind: Movement['kind']; amount_cents: string }>(
    `SELECT id, kind, amount_cents::text AS amount_cents FROM card_transactions WHERE network_txn_id = $1`,
    [networkTxnId],
  );
  const r = rows[0];
  if (r === undefined) throw new Error(`14 posted nothing for ${networkTxnId}`);
  return { cardTxnId: r.id, networkTxnId, kind: r.kind, amountCents: Number(r.amount_cents) };
}

/** Authorize, then clear the exact amount: one capture in card_transactions. */
export async function purchase(db: TestDb, s: Spender, amountCents: number): Promise<Movement> {
  const authorizationId = networkId('nau');
  await deliver(await network.authorize(s.token, { amountCents, authorizationId }));
  const clearingId = networkId('ncl');
  await deliver(await network.clear(s.token, { authorizationId, amountCents, clearingId }));
  return movement(db, clearingId);
}

/** A clearing with no authorization: 14 posts it as a force capture. */
export async function forceCapture(db: TestDb, s: Spender, amountCents: number): Promise<Movement> {
  const clearingId = networkId('ncl');
  await deliver(await network.clear(s.token, { authorizationId: null, amountCents, clearingId }));
  return movement(db, clearingId);
}

export async function refund(db: TestDb, s: Spender, amountCents: number): Promise<Movement> {
  const refundId = networkId('nrf');
  await deliver(await network.refund(s.token, { amountCents, refundId }));
  return movement(db, refundId);
}

/** The line the network reports for a movement, exact unless overridden. */
export function lineFor(m: Movement, over: Partial<IssuerSettlementLine> = {}): IssuerSettlementLine {
  return {
    networkTxnId: m.networkTxnId,
    // Split 16: a chargeback and a representment are reported as themselves.
    type: m.kind === 'refund' || m.kind === 'chargeback' || m.kind === 'representment' ? m.kind : 'purchase',
    amountCents: m.amountCents,
    interchangeCents: simulatedInterchange(over.amountCents ?? m.amountCents),
    clearedAt: '2026-12-06T12:00:00Z',
    ...over,
  };
}

/** A line naming a transaction 14 never posted. */
export function strangerLine(amountCents: number, type: 'purchase' | 'refund' = 'purchase'): IssuerSettlementLine {
  return {
    networkTxnId: networkId(type === 'purchase' ? 'ncl' : 'nrf'),
    type,
    amountCents,
    interchangeCents: simulatedInterchange(amountCents),
    clearedAt: '2026-12-06T12:00:00Z',
  };
}

/** The trailer's declared net, computed independently of the parser. Purchases and (split 16)
 *  representments are cash out; refunds and chargebacks come back. */
export function declaredNet(lines: readonly IssuerSettlementLine[]): number {
  const out = (t: IssuerSettlementLine['type']): boolean => t === 'purchase' || t === 'representment';
  return lines.reduce((a, l) => a + (out(l.type) ? 1 : -1) * (l.amountCents - l.interchangeCents), 0);
}

/** A business date no other test in this process uses: keeps per-day prefixes apart in the
 *  shared bucket. */
let dateSeq = 0;
export function uniqueBusinessDate(): string {
  const base = Date.UTC(2090, 0, 1) + ((process.pid * 397 + (dateSeq += 1) * 7919) % 30_000) * 86_400_000;
  return new Date(base).toISOString().slice(0, 10);
}

/** The object metadata the network attaches (plan V5): its signature over the exact bytes.
 * `signature: null` sends the report unsigned; a string sends that signature instead. */
function reportMetadata(bytes: Buffer, signature?: string | null): Record<string, string> | undefined {
  if (signature === null) return undefined;
  return { [ISSUER_REPORT_SIGNATURE_META]: signature ?? signIssuerReport(bytes) };
}

/** Uploads a rendered, signed report under a test key and ingests it through 11's pipeline. */
export async function ingestReport(
  lines: readonly IssuerSettlementLine[],
  opts: {
    businessDate?: string; faults?: IngestFaults; bytes?: Buffer; signature?: string | null;
  } = {},
): Promise<IngestResult & { key: string; bucket: string }> {
  const bytes = opts.bytes ?? renderIssuerSettlementReport(opts.businessDate ?? '2026-12-06', lines);
  const { bucket, key } = await uploadFile(bytes, reportMetadata(bytes, opts.signature));
  const result = await run(() =>
    ingestSettlementFile({ rail: 'card_issuing', s3Bucket: bucket, s3Key: key, trigger: 'manual' }, opts.faults));
  return { ...result, bucket, key };
}

/** Drops a signed report where the network does: the per-day prefix the nightly run lists. */
export async function dropReport(
  businessDate: string, lines: readonly IssuerSettlementLine[],
  opts: { signature?: string | null; name?: string } = {},
): Promise<string> {
  const key = `${ISSUER_REPORT_PREFIX}/${businessDate}/${opts.name ?? 'report'}-${process.pid}.csv`;
  const bytes = renderIssuerSettlementReport(businessDate, lines);
  await s3().send(new PutObjectCommand({
    Bucket: getConfig().rails.settlementBucket, Key: key, Body: bytes,
    Metadata: reportMetadata(bytes, opts.signature),
  }));
  return key;
}

export async function balance(db: TestDb, accountId: string): Promise<number> {
  const { rows } = await db.pool.query<{ b: string }>(`SELECT balance_cents::text AS b FROM accounts WHERE id = $1`, [accountId]);
  return Number(rows[0]?.b ?? 0);
}

export async function balances(db: TestDb): Promise<{ settlement: number; interchange: number; payout: number; suspense: number }> {
  const [settlement, interchange, payout, suspense] = await Promise.all(
    [CARD_SETTLEMENT, INTERCHANGE, PAYOUT_CLEARING, SUSPENSE].map((id) => balance(db, id)),
  );
  return { settlement: settlement ?? 0, interchange: interchange ?? 0, payout: payout ?? 0, suspense: suspense ?? 0 };
}

/** Σ signed payout_clearing over the refs a file posted (credit positive: cash leaving). */
export async function cashPostedBy(db: TestDb, fileId: string): Promise<number> {
  const { rows } = await db.pool.query<{ n: string | null }>(
    `SELECT sum(CASE WHEN e.direction = 'credit' THEN e.amount_cents ELSE -e.amount_cents END)::text AS n
       FROM ledger_entries e JOIN recon_postings p ON p.ref_id = e.ref_id
      WHERE p.file_id = $1 AND e.account_id = $2`,
    [fileId, PAYOUT_CLEARING],
  );
  return Number(rows[0]?.n ?? 0);
}

export async function breaksFor(db: TestDb, fileId: string): Promise<Array<{
  classification: string; amount: number; delta: number | null; cardTxnId: string | null; suspenseRefId: string | null; state: string;
}>> {
  const { rows } = await db.pool.query<{
    classification: string; amount_cents: string; delta_cents: string | null; card_txn_id: string | null;
    suspense_ref_id: string | null; state: string;
  }>(
    `SELECT b.classification, b.amount_cents::text AS amount_cents, b.delta_cents::text AS delta_cents,
            b.card_txn_id, b.suspense_ref_id, b.state
       FROM recon_breaks b JOIN recon_file_runs r ON r.id = b.detected_by_run_id
      WHERE r.file_id = $1 ORDER BY b.opened_at, b.id`,
    [fileId],
  );
  return rows.map((r) => ({
    classification: r.classification, amount: Number(r.amount_cents),
    delta: r.delta_cents === null ? null : Number(r.delta_cents), cardTxnId: r.card_txn_id,
    suspenseRefId: r.suspense_ref_id, state: r.state,
  }));
}
