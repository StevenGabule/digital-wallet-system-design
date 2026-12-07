/**
 * Split 10 §3.7/§4.4 — the immutable audit store's application face. The application
 * supplies only the payload; chain_seq/prev_hash/record_hash are DB-assigned by a
 * SECURITY DEFINER trigger the calling role cannot influence. Same transaction as the
 * action it records; an action that cannot be audited does not happen.
 */
import { createHash } from 'node:crypto';
import { AppError } from '@app/core';
import { getPool, query, type Tx } from '@app/db';

export interface AuditRecordInput {
  correlationId: string;
  actorKind: 'agent' | 'system' | 'user';
  actorId: string;
  actorScopes: readonly string[];
  actorIp?: string;
  action: string;
  subjectKind: 'dispute' | 'reversal_request' | 'freeze' | 'suspense_position' | 'account' | 'card_chargeback';
  subjectId: string;
  before: unknown | null;
  after: unknown | null;
  reasonCode?: string;
  reasonText?: string;
}

/** §8 failure 12: one retry on a same-actor chain collision; a second failure aborts. */
export async function writeAudit(tx: Tx, rec: AuditRecordInput): Promise<void> {
  const insert = () =>
    tx.query(
      `INSERT INTO audit.support_actions
         (chain_key, chain_seq, correlation_id, actor_kind, actor_id, actor_scopes, actor_ip,
          action, subject_kind, subject_id, before_json, after_json, reason_code, reason_text,
          prev_hash, record_hash)
       VALUES ($1, 0, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, '', '')`,
      [
        rec.actorId, rec.correlationId, rec.actorKind, rec.actorId, [...rec.actorScopes],
        rec.actorIp ?? null, rec.action, rec.subjectKind, rec.subjectId,
        rec.before === null ? null : JSON.stringify(rec.before),
        rec.after === null ? null : JSON.stringify(rec.after),
        rec.reasonCode ?? null, rec.reasonText ?? null,
      ],
    );
  try {
    await insert();
  } catch (e) {
    const cause = ((e as { cause?: unknown }).cause ?? e) as { code?: string; constraint?: string };
    if (cause.code === '23505' && cause.constraint === 'support_actions_chain_uniq') {
      await insert(); // the trigger recomputes seq from the now-committed neighbour
      return;
    }
    throw e;
  }
}

interface AuditRow {
  id: string;
  chain_key: string;
  chain_seq: string;
  occurred_at: Date;
  prev_hash: string;
  record_hash: string;
  canonical: string;
}

/**
 * §4.4 — recomputes the chain via the wallet_audit_reader role (SET ROLE on a dedicated
 * connection; plan D7 records the NOLOGIN shape). Reports the first break.
 */
export async function verifyAuditChain(
  chainKey: string,
  opts: { from?: Date; to?: Date } = {},
): Promise<{ ok: boolean; checked: number; brokenAtSeq: bigint | null }> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE wallet_audit_reader');
    const { rows } = await client.query<AuditRow>(
      `SELECT id::text AS id, chain_key, chain_seq::text AS chain_seq, occurred_at,
              prev_hash, record_hash, audit.canonical(a.*) AS canonical
         FROM audit.support_actions a
        WHERE chain_key = $1
          AND ($2::timestamptz IS NULL OR occurred_at >= $2)
          AND ($3::timestamptz IS NULL OR occurred_at <= $3)
        ORDER BY chain_seq`,
      [chainKey, opts.from ?? null, opts.to ?? null],
    );
    await client.query('COMMIT');

    // With a windowed read the first link's back-pointer is trusted; verification is
    // forward from there. An unwindowed read anchors at the genesis hash.
    let prevHash: string | null = opts.from === undefined ? repeatZero() : null;
    let checked = 0;
    for (const row of rows) {
      if (prevHash !== null && row.prev_hash !== prevHash) {
        return { ok: false, checked, brokenAtSeq: BigInt(row.chain_seq) };
      }
      const recomputed = createHash('sha256').update(row.prev_hash + row.canonical).digest('hex');
      if (recomputed !== row.record_hash) {
        return { ok: false, checked, brokenAtSeq: BigInt(row.chain_seq) };
      }
      prevHash = row.record_hash;
      checked += 1;
    }
    return { ok: true, checked, brokenAtSeq: null };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

const repeatZero = (): string => '0'.repeat(64);

/** §9.7's negative control: proves the app role's INSERT-only grant is real. */
export async function appRoleCanReadAudit(): Promise<boolean> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE app_rw');
    await client.query('SELECT 1 FROM audit.support_actions LIMIT 1');
    await client.query('ROLLBACK');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    return false;
  } finally {
    client.release();
  }
}

/** M9: "what did you think was true on the 14th" — one range scan, knowledge-time only. */
export async function getBalanceAsOf(
  accountId: string,
  asOf: Date,
): Promise<{ balanceCents: number; entryCount: number; asOf: Date }> {
  // One clock — the ledger's. The host's wall clock can trail the database's (§8: clock
  // skew shows up as negative lag, never as a wrong answer).
  const { rows: nowRows } = await query<{ now: Date }>(`SELECT now() AS now`);
  if (asOf.getTime() > (nowRows[0]?.now.getTime() ?? Date.now())) {
    throw new AppError({ code: 'as_of_in_future', httpStatus: 422, message: 'asOf must not be in the future' });
  }
  const { rows } = await query<{ sum: string; n: string }>(
    `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0)::text AS sum,
            count(*)::text AS n
       FROM ledger_entries
      WHERE account_id = $1 AND created_at <= $2 AND state = 'settled'`,
    [accountId, asOf],
  );
  return { balanceCents: Number(rows[0]?.sum ?? 0), entryCount: Number(rows[0]?.n ?? 0), asOf };
}

/** M9: "…and when did you learn otherwise" — the discovery timeline off reverses_ref_id,
 *  and, for a card purchase, off its chargeback (split 16). */
export async function getCorrectionHistory(refId: string): Promise<
  Array<{
    reversalRefId: string;
    shape: string;
    amountCents: number;
    postedAt: Date;
    reasonCode: string;
    disputeId: string | null;
  }>
> {
  const { rows } = await query<{
    ref_id: string; posted_at: Date; shape: string | null; amount_cents: string | null;
    reason_code: string | null; dispute_id: string | null;
  }>(
    // Split 16 (plan D11, review P4): a card purchase is corrected by the network, not by
    // reverses_ref_id, so its chargeback and representment movements join the timeline with
    // their kind as the shape.
    `SELECT ref_id, posted_at, shape, amount_cents, reason_code, dispute_id FROM (
       SELECT e.ref_id, MIN(e.created_at) AS posted_at,
              r.shape::text AS shape, r.amount_cents::text AS amount_cents,
              r.reason_code, r.dispute_id
         FROM ledger_entries e
         LEFT JOIN reversal_requests r ON r.executed_ref_id = e.ref_id
        WHERE e.reverses_ref_id = $1
        GROUP BY e.ref_id, r.shape, r.amount_cents, r.reason_code, r.dispute_id
       UNION ALL
       SELECT m.ref_id, m.created_at AS posted_at,
              m.kind AS shape, m.amount_cents::text AS amount_cents,
              cb.reason AS reason_code, cb.dispute_id
         FROM card_transactions cap
         JOIN card_chargebacks cb ON cb.capture_txn_id = cap.id
         JOIN card_transactions m ON m.id IN (cb.chargeback_card_txn_id, cb.representment_card_txn_id)
        WHERE cap.ref_id = $1
     ) t
     ORDER BY posted_at, ref_id`,
    [refId],
  );
  return rows.map((r) => ({
    reversalRefId: r.ref_id,
    shape: r.shape ?? 'unknown',
    amountCents: Number(r.amount_cents ?? 0),
    postedAt: r.posted_at,
    reasonCode: r.reason_code ?? 'unknown',
    disputeId: r.dispute_id,
  }));
}
