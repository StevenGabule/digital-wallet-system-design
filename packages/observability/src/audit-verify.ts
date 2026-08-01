/**
 * Split 13 §4.4 — chain and completeness verification over audit.ledger_mutations, on the
 * wallet_audit_reader role (10's SET LOCAL ROLE shape). Chains are enumerated for THIS
 * schema only (plan D3: chain keys are schema-qualified because the audit schema is global
 * while the harness runs one schema per suite).
 */
import { createHash } from 'node:crypto';
import { getPool, query } from '@app/db';
import { auditReaderQuery } from './ops-db.ts';

interface MutationRow {
  chain_seq: string;
  prev_hash: string;
  record_hash: string;
  canonical: string;
}

async function schemaPrefix(): Promise<string> {
  const { rows } = await query<{ s: string }>('SELECT current_schema() AS s');
  return `${rows[0]?.s ?? 'public'}:`;
}

/** Recomputes one chain; reports the first break. Uses the audit-reader role. */
export async function verifyLedgerAuditChain(
  chainKey: string,
  opts: { from?: Date; to?: Date } = {},
): Promise<{ ok: boolean; checked: number; brokenAtSeq: bigint | null }> {
  const client = await getPool().connect();
  let rows: MutationRow[];
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE wallet_audit_reader');
    const res = await client.query<MutationRow>(
      `SELECT m.chain_seq::text AS chain_seq, m.prev_hash, m.record_hash,
              audit.canonical_mutation(m.*) AS canonical
         FROM audit.ledger_mutations m
        WHERE m.chain_key = $1
          AND ($2::timestamptz IS NULL OR m.occurred_at >= $2)
          AND ($3::timestamptz IS NULL OR m.occurred_at <= $3)
        ORDER BY m.chain_seq`,
      [chainKey, opts.from ?? null, opts.to ?? null],
    );
    await client.query('COMMIT');
    rows = res.rows;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
    throw e;
  }
  client.release();

  // With a windowed read the first link's back-pointer is trusted; an unwindowed read
  // anchors at the genesis hash (10's verifier, verbatim in shape).
  let prevHash: string | null = opts.from === undefined ? '0'.repeat(64) : null;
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
}

/** Every chain this schema produced. Nightly; the caller emits ops.audit_chain_broken. */
export async function verifyAllLedgerAuditChains(): Promise<{
  ok: boolean;
  chains: number;
  broken: Array<{ chainKey: string; seq: bigint }>;
}> {
  const prefix = await schemaPrefix();
  const client = await getPool().connect();
  let keys: string[];
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE wallet_audit_reader');
    const res = await client.query<{ chain_key: string }>(
      `SELECT DISTINCT chain_key FROM audit.ledger_mutations WHERE chain_key LIKE $1 || '%'`,
      [prefix],
    );
    await client.query('COMMIT');
    keys = res.rows.map((r) => r.chain_key);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
    throw e;
  }
  client.release();

  const broken: Array<{ chainKey: string; seq: bigint }> = [];
  for (const chainKey of keys) {
    const result = await verifyLedgerAuditChain(chainKey);
    if (!result.ok && result.brokenAtSeq !== null) {
      broken.push({ chainKey, seq: result.brokenAtSeq });
    }
  }
  return { ok: broken.length === 0, chains: keys.length, broken };
}

/** N8's completeness assertion: every ledger_entries row in the window has a matching
 *  audit record, and no audit row is 'unattributed'. */
export async function verifyAuditCompleteness(
  from: Date,
  to: Date,
): Promise<{ entries: number; audited: number; unattributed: number; missingEntryIds: string[] }> {
  const prefix = await schemaPrefix();
  // Ledger side on the application posture — its own schema, its own right to read it.
  const entryRows = await query<{ id: string }>(
    `SELECT id FROM ledger_entries WHERE created_at >= $1 AND created_at < $2`,
    [from, to],
  );
  // Audit side on the reader role — the ONLY role with SELECT on the store.
  const auditedRows = await auditReaderQuery<{ subject_id: string }>(
    `SELECT subject_id FROM audit.ledger_mutations
      WHERE subject_kind = 'ledger_entry' AND chain_key LIKE $1 || '%'`,
    [prefix],
  );
  const unattributed = await auditReaderQuery<{ n: string }>(
    `SELECT count(*)::text AS n FROM audit.ledger_mutations
      WHERE chain_key LIKE $3 || '%' AND actor_kind = 'unattributed'
        AND occurred_at >= $1 AND occurred_at < $2`,
    [from, to, prefix],
  );
  const audited = new Set(auditedRows.rows.map((r) => r.subject_id));
  const missing = entryRows.rows.filter((r) => !audited.has(r.id)).slice(0, 50);
  return {
    entries: entryRows.rows.length,
    audited: entryRows.rows.filter((r) => audited.has(r.id)).length,
    unattributed: Number(unattributed.rows[0]?.n ?? 0),
    missingEntryIds: missing.map((r) => r.id),
  };
}
