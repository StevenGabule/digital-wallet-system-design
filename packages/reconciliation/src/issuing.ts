/**
 * Split 15 — the card_issuing rail: the network's daily settlement report against 14's posted
 * card movements. See 15-card-settlement/spec.md.
 *
 * 11's `ingestSettlementFile` owns everything about the FILE: the content hash, the run claim and
 * its 409, crash-resume, rejection, record dedupe and completion (plan D2). This module owns what a
 * report LINE means. One line is one unit in one SERIALIZABLE transaction:
 *   - its classification (§6.2),
 *   - exactly §6.3's legs,
 *   - the match row and the record's new state.
 * A crash between lines leaves every finished line with its whole effect and no line with half
 * of one.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getConfig, s3 } from '@app/config';
import { newId, type Money } from '@app/core';
import { withTransaction, type Tx } from '@app/db';
import { postEntries, type Leg } from '@app/ledger';
import { enqueueEvent } from '@app/outbox';
import { deriveReconRef } from './refs.ts';
import { claimPosting, PAYOUT_CLEARING, postSuspense } from './settle.ts';

/** 14's settlement liability: what the platform owes the network for posted card spend. */
export const CARD_SETTLEMENT = 'acc_card_settlement_usd';
/** Split 15 §3.1: what the platform earns as card issuer. */
export const INTERCHANGE_REVENUE = 'acc_interchange_revenue_usd';
/** §6.1: where the network drops the report, one prefix per business date. */
export const ISSUER_REPORT_PREFIX = 'card_issuing/issuer_settlement';
/** §6.1 (plan V5): the S3 user-metadata key carrying the report's signature. */
export const ISSUER_REPORT_SIGNATURE_META = 'signature';

/**
 * Plan V5: the report is authenticated like 14's webhooks. Anyone who can write under the prefix
 * could otherwise post a forged report, and a forged report can mark movements settled and park
 * whatever it likes in suspense. The key is derived from the network's shared secret
 * (`CARD_ISSUING_WEBHOOK_SECRET`) with a fixed label, so a webhook signature can never pass as a
 * report signature and no new secret has to be provisioned.
 */
function issuerReportKey(): Buffer {
  return createHmac('sha256', getConfig().cardIssuing.webhookSecret)
    .update('issuer-settlement-report/v1').digest();
}

/** Hex HMAC-SHA256 of the exact report bytes. The network side (and its simulator) signs. */
export function signIssuerReport(bytes: Buffer): string {
  return createHmac('sha256', issuerReportKey()).update(bytes).digest('hex');
}

/** Constant-time check of a signature from the object's metadata; a missing one fails. */
export function verifyIssuerReport(bytes: Buffer, signature: string | undefined): boolean {
  if (signature === undefined || !/^[0-9a-f]{64}$/.test(signature)) return false;
  return timingSafeEqual(Buffer.from(signIssuerReport(bytes), 'hex'), Buffer.from(signature, 'hex'));
}

const serializable = { isolation: 'serializable' as const };

type CashDirection = 'inbound' | 'outbound';
const opposite = (d: CashDirection): CashDirection => (d === 'inbound' ? 'outbound' : 'inbound');

/** One report line, as 11's pipeline persisted it (`recon_records`). */
export interface IssuingRecordRow {
  id: string;
  record_sha256: string;
  rail_reference: string | null;
  /** outbound = a purchase or representment the platform pays; inbound = a refund or
   *  chargeback the network returns. */
  direction: CashDirection;
  /** Split 16 (plan D14): with `direction`, the line's kind. */
  record_type: string;
  gross_amount_cents: string;
  net_amount_cents: string;
}

/** The 14 movement a line names: `card_transactions`, by the network's own id. */
export interface CardMovement {
  id: string;
  kind: 'capture' | 'force_capture' | 'refund' | 'chargeback' | 'representment';
  amountCents: number;
}

/**
 * Split 16 (plan D14): the movement kinds a line can settle, by (record_type, direction).
 * 15 told a purchase from a refund by direction alone; a chargeback is inbound like a refund.
 */
function settlesKinds(recordType: string, direction: CashDirection): readonly CardMovement['kind'][] {
  if (recordType === 'settlement') return direction === 'outbound' ? ['capture', 'force_capture'] : ['refund'];
  if (recordType === 'chargeback' && direction === 'inbound') return ['chargeback'];
  if (recordType === 'representment' && direction === 'outbound') return ['representment'];
  return [];
}

export type IssuingVerdict =
  | { kind: 'matched'; movement: CardMovement }
  | { kind: 'mismatch'; movement: CardMovement; deltaCents: number }
  | {
      kind: 'unexplained';
      reason: 'no_movement' | 'kind_mismatch' | 'already_settled' | 'mismatch_below_interchange';
    };

/**
 * §6.2, pure. `deltaCents` is signed: network − ledger. A purchase line matches a capture or a
 * force capture; a refund line matches a refund; split 16's chargeback and representment lines
 * match their own kinds. Exact on the id, with no fuzzy pass (plan D5): 14 made the id unique,
 * so anything that does not agree is a break, not a candidate.
 */
export function classifyIssuingLine(
  line: { direction: CashDirection; recordType: string; grossCents: number; interchangeCents: number },
  movement: CardMovement | undefined,
  alreadySettled: boolean,
): IssuingVerdict {
  if (movement === undefined) return { kind: 'unexplained', reason: 'no_movement' };
  if (!settlesKinds(line.recordType, line.direction).includes(movement.kind)) {
    return { kind: 'unexplained', reason: 'kind_mismatch' };
  }
  // The network settled this movement before. The cash moved again, and nothing in the
  // ledger explains the second time.
  if (alreadySettled) return { kind: 'unexplained', reason: 'already_settled' };
  if (movement.amountCents === line.grossCents) return { kind: 'matched', movement };
  // With the ledger amount at or under the interchange there is no positive cash leg to settle,
  // so the whole line waits for a human.
  if (movement.amountCents <= line.interchangeCents) {
    return { kind: 'unexplained', reason: 'mismatch_below_interchange' };
  }
  return { kind: 'mismatch', movement, deltaCents: line.grossCents - movement.amountCents };
}

/**
 * §6.3's settle posting, pure. A purchase pays down card_settlement by the LEDGER amount `L`,
 * recognizes interchange `I`, and records `L − I` of cash leaving; a refund is the mirror.
 * Split 16 §6.6: a representment settles as a purchase (outbound), a chargeback as a refund
 * (inbound), so the shape follows the direction alone.
 * The interchange leg is omitted at zero (postEntries refuses a zero leg).
 */
export function issuingSettleLegs(direction: CashDirection, ledgerCents: number, interchangeCents: number): Leg[] {
  const purchase = direction === 'outbound';
  const legs: Leg[] = [
    { accountId: CARD_SETTLEMENT, direction: purchase ? 'debit' : 'credit', amountCents: ledgerCents as Money },
  ];
  if (interchangeCents > 0) {
    legs.push({ accountId: INTERCHANGE_REVENUE, direction: purchase ? 'credit' : 'debit', amountCents: interchangeCents as Money });
  }
  legs.push({
    accountId: PAYOUT_CLEARING,
    direction: purchase ? 'credit' : 'debit',
    amountCents: (ledgerCents - interchangeCents) as Money,
  });
  return legs;
}

type UnitOutcome = 'matched' | 'break' | 'skipped';

/**
 * Applies a report's still-unmatched lines in file order, one transaction each. Called by 11's
 * `ingestSettlementFile` for `rail = 'card_issuing'` in place of the expectation matcher.
 * `countPosting` increments the run's `postings_made` inside the posting's own transaction
 * (11's §6.4 rule); `tick` is 11's crash-resume test seam.
 */
export async function applyIssuingRecords(args: {
  fileId: string;
  runId: string;
  businessDate: string;
  records: IssuingRecordRow[];
  countPosting: (tx: Tx) => Promise<void>;
  tick: () => void;
}): Promise<{ recordsMatched: number; breaksOpened: number }> {
  let recordsMatched = 0;
  let breaksOpened = 0;
  for (const rec of args.records) {
    // Counted after commit, not inside the closure: withTransaction may run it more than once.
    const outcome = await withTransaction((tx) => applyLine(tx, rec, args), serializable);
    if (outcome === 'matched') recordsMatched += 1;
    if (outcome === 'break') breaksOpened += 1;
    args.tick();
  }
  return { recordsMatched, breaksOpened };
}

async function applyLine(
  tx: Tx,
  rec: IssuingRecordRow,
  ctx: { fileId: string; runId: string; businessDate: string; countPosting: (tx: Tx) => Promise<void> },
): Promise<UnitOutcome> {
  // Resume-safe: a line an earlier attempt finished already has its whole effect.
  const { rows: current } = await tx.query<{ match_state: string }>(
    `SELECT match_state FROM recon_records WHERE id = $1 FOR UPDATE`,
    [rec.id],
  );
  if (current[0]?.match_state !== 'unmatched') return 'skipped';

  const sha = rec.record_sha256.trim();
  const gross = Number(rec.gross_amount_cents);
  const interchange = gross - Number(rec.net_amount_cents);
  const { rows: found } = await tx.query<{ id: string; kind: CardMovement['kind']; amount_cents: string }>(
    `SELECT id, kind, amount_cents::text AS amount_cents FROM card_transactions WHERE network_txn_id = $1`,
    [rec.rail_reference ?? ''],
  );
  const movement: CardMovement | undefined = found[0] === undefined
    ? undefined
    : { id: found[0].id, kind: found[0].kind, amountCents: Number(found[0].amount_cents) };
  let alreadySettled = false;
  if (movement !== undefined) {
    // No row lock needed: the match row's primary key is the arbiter. Two runs racing to settle
    // one movement both read "unsettled" here, and SERIALIZABLE cancels the second; its retry
    // sees the first's row.
    const { rows } = await tx.query(`SELECT 1 FROM card_settlement_matches WHERE card_txn_id = $1`, [movement.id]);
    alreadySettled = rows.length > 0;
  }
  const verdict = classifyIssuingLine(
    { direction: rec.direction, recordType: rec.record_type, grossCents: gross, interchangeCents: interchange },
    movement,
    alreadySettled,
  );

  if (verdict.kind === 'matched' || verdict.kind === 'mismatch') {
    await settleMovement(tx, rec, verdict.movement, interchange, ctx);
  }
  if (verdict.kind === 'matched') {
    await tx.query(
      `UPDATE recon_records SET match_state = 'matched', matched_pass = 'P1' WHERE id = $1`,
      [rec.id],
    );
    return 'matched';
  }

  // A break: amount_mismatch (settled at the ledger amount; the delta waits in suspense), or
  // unmatched_in_file (the whole net waits in suspense).
  const cfg = getConfig().recon;
  const classification = verdict.kind === 'mismatch' ? 'amount_mismatch' : 'unmatched_in_file';
  const severity = gross >= cfg.highSeverityCents ? 'high' : 'normal';
  const { rows: inserted } = await tx.query<{ id: string }>(
    `INSERT INTO recon_breaks (id, classification, rail, business_date, detected_by_run_id,
                               record_id, card_txn_id, amount_cents, delta_cents, severity)
     VALUES ($1, $2, 'card_issuing', $3::date, $4, $5, $6, $7, $8, $9)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      newId('brk'), classification, ctx.businessDate, ctx.runId, rec.id,
      // An unexplained line's subject is the LINE: a movement the network settles three times
      // must open two breaks, and a (movement, class) key would swallow the second.
      verdict.kind === 'mismatch' ? verdict.movement.id : null,
      gross, verdict.kind === 'mismatch' ? verdict.deltaCents : null, severity,
    ],
  );
  const breakId = inserted[0]?.id;
  if (breakId === undefined) return 'skipped'; // structurally unreachable: the line was unmatched

  let suspenseRefId: string;
  let amountCents: number;
  let cashDirection: CashDirection;
  if (verdict.kind === 'mismatch') {
    // The network moved |delta| more (or less) cash than the ledger amount explains.
    suspenseRefId = deriveReconRef('suspense', `${sha}:delta`);
    amountCents = Math.abs(verdict.deltaCents);
    cashDirection = verdict.deltaCents > 0 ? rec.direction : opposite(rec.direction);
  } else {
    suspenseRefId = deriveReconRef('suspense', `${sha}:unmatched`);
    amountCents = gross - interchange;
    cashDirection = rec.direction;
  }
  if (await postSuspense(tx, {
    guardRef: suspenseRefId,
    amountCents: amountCents as Money,
    cashDirection,
    clearingAccountId: PAYOUT_CLEARING,
    fileId: ctx.fileId,
    recordId: rec.id,
    breakId,
  })) {
    await ctx.countPosting(tx);
  }
  await tx.query(`UPDATE recon_breaks SET suspense_ref_id = $2 WHERE id = $1`, [breakId, suspenseRefId]);
  await tx.query(`UPDATE recon_records SET match_state = 'broken' WHERE id = $1`, [rec.id]);
  await enqueueEvent(tx, {
    type: 'recon.break.opened',
    aggregateId: breakId,
    payload: {
      breakId, classification, rail: 'card_issuing', businessDate: ctx.businessDate,
      amountCents: gross, deltaCents: verdict.kind === 'mismatch' ? verdict.deltaCents : null,
      severity, suspenseRefId, cardTxnId: verdict.kind === 'mismatch' ? verdict.movement.id : null,
    },
  });
  return 'break';
}

/** §6.3's settle posting plus the match row; auto-resolves the movement's stale break. */
async function settleMovement(
  tx: Tx,
  rec: IssuingRecordRow,
  movement: CardMovement,
  interchange: number,
  ctx: { fileId: string; countPosting: (tx: Tx) => Promise<void> },
): Promise<void> {
  const settleRef = deriveReconRef('settle', `card_issuing:${rec.record_sha256.trim()}`);
  const fresh = await claimPosting(tx, {
    refId: settleRef, kind: 'settle', amountCents: movement.amountCents as Money,
    fileId: ctx.fileId, recordId: rec.id,
  });
  if (fresh) {
    await postEntries(tx, { refId: settleRef, legs: issuingSettleLegs(rec.direction, movement.amountCents, interchange) });
    await ctx.countPosting(tx);
  }
  await tx.query(
    `INSERT INTO card_settlement_matches
       (card_txn_id, record_id, file_id, settle_ref_id, network_amount_cents, interchange_cents)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [movement.id, rec.id, ctx.fileId, settleRef, Number(rec.gross_amount_cents), interchange],
  );
  // §6.4: a late report explaining a movement the sweep flagged closes that break, with the
  // settling line stamped onto it (11's settleExpectation does the same for expectations).
  await tx.query(
    `UPDATE recon_breaks
        SET state = 'auto_resolved', resolved_at = now(), version = version + 1,
            record_id = COALESCE(record_id, $2)
      WHERE card_txn_id = $1 AND classification = 'stale_pending' AND state IN ('open', 'assigned')`,
    [movement.id, rec.id],
  );
  if (fresh) {
    await enqueueEvent(tx, {
      type: 'recon.settlement.posted',
      aggregateId: settleRef,
      payload: {
        refId: settleRef, cardTxnId: movement.id, recordIds: [rec.id], pass: 'P1',
        amountCents: movement.amountCents, interchangeCents: interchange,
        clearingAccountId: CARD_SETTLEMENT,
      },
    });
  }
}

/**
 * §6.4 — a posted card movement no report has settled after RECON_CARD_SETTLE_DAYS opens one
 * stale_pending break. No posting: the liability already sits in card_settlement, and finance's
 * question is only why the network has not taken it. Sweeper breaks carry no run (11's D8).
 * Idempotent through recon_breaks_card_txn_uq.
 */
export async function sweepUnsettledCardTransactions(args: { asOf: Date }): Promise<{ breaksOpened: number }> {
  const cfg = getConfig().recon;
  const cutoff = new Date(args.asOf.getTime() - cfg.cardSettleDays * 86_400_000);
  const { rows: stale } = await withTransaction((tx) =>
    tx.query<{ id: string; amount_cents: string; business_date: string }>(
      `SELECT t.id, t.amount_cents::text AS amount_cents,
              (t.created_at AT TIME ZONE 'UTC')::date::text AS business_date
         FROM card_transactions t
        WHERE t.created_at <= $1
          AND NOT EXISTS (SELECT 1 FROM card_settlement_matches m WHERE m.card_txn_id = t.id)
          AND NOT EXISTS (SELECT 1 FROM recon_breaks b
                           WHERE b.card_txn_id = t.id AND b.classification = 'stale_pending')
        ORDER BY t.created_at, t.id`,
      [cutoff],
    ),
  );
  let breaksOpened = 0;
  for (const t of stale) {
    const opened = await withTransaction(async (tx) => {
      const severity = Number(t.amount_cents) >= cfg.highSeverityCents ? 'high' : 'normal';
      const { rows: inserted } = await tx.query<{ id: string }>(
        `INSERT INTO recon_breaks (id, classification, rail, business_date, card_txn_id, amount_cents, severity)
         SELECT $1, 'stale_pending', 'card_issuing', $2::date, $3, $4, $5
          WHERE NOT EXISTS (SELECT 1 FROM card_settlement_matches WHERE card_txn_id = $3)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [newId('brk'), t.business_date, t.id, Number(t.amount_cents), severity],
      );
      const breakId = inserted[0]?.id;
      if (breakId === undefined) return false;
      await enqueueEvent(tx, {
        type: 'recon.break.opened',
        aggregateId: breakId,
        payload: {
          breakId, classification: 'stale_pending', rail: 'card_issuing', businessDate: t.business_date,
          amountCents: Number(t.amount_cents), deltaCents: null, severity, suspenseRefId: null,
          cardTxnId: t.id,
        },
      });
      return true;
    }, serializable);
    if (opened) breaksOpened += 1;
  }
  return { breaksOpened };
}

/**
 * §6.5 — the issuing network is not one of 04's simulated rails, so there is no
 * `settlement_files` row to discover: an external network drops its report into a prefix
 * (plan D7). Returns the keys for one business date, oldest name first.
 */
export async function listIssuerReports(businessDate: string): Promise<Array<{ s3Bucket: string; s3Key: string }>> {
  const bucket = getConfig().rails.settlementBucket;
  const out: Array<{ s3Bucket: string; s3Key: string }> = [];
  let token: string | undefined;
  do {
    const page = await s3().send(new ListObjectsV2Command({
      Bucket: bucket, Prefix: `${ISSUER_REPORT_PREFIX}/${businessDate}/`, ContinuationToken: token,
    }));
    for (const o of page.Contents ?? []) if (o.Key !== undefined) out.push({ s3Bucket: bucket, s3Key: o.Key });
    token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
  } while (token !== undefined);
  return out.sort((a, b) => a.s3Key.localeCompare(b.s3Key));
}
