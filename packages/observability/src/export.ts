/**
 * Split 13 §6.3 — the off-database copy: the SAME Object-Locked bucket and hourly NDJSON
 * shape as 10's exporter, under a second prefix. If the in-database chain ever proves
 * tampering, this is the copy that says what the record said.
 */
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getConfig, s3 } from '@app/config';
import { getPool } from '@app/db';
import { log } from '@app/core';

/** Exports one clock-hour of ledger mutations as NDJSON, keyed by the hour — idempotent
 *  (the same hour re-exports to the same key with the same bytes). Reader role only. */
export async function exportLedgerMutationsHour(
  hourStart: Date,
): Promise<{ key: string; records: number }> {
  const from = new Date(hourStart);
  from.setUTCMinutes(0, 0, 0);
  const to = new Date(from.getTime() + 3_600_000);
  const client = await getPool().connect();
  let lines: string[];
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE wallet_audit_reader');
    const { rows } = await client.query<{ doc: string }>(
      `SELECT row_to_json(m)::text AS doc FROM audit.ledger_mutations m
        WHERE occurred_at >= $1 AND occurred_at < $2 ORDER BY chain_key, chain_seq`,
      [from, to],
    );
    await client.query('COMMIT');
    lines = rows.map((r) => r.doc);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }

  // 10's bucket, 13's prefix: one Object-Locked destination, two stores.
  const key = `audit-ledger/${from.toISOString().slice(0, 13)}.ndjson`;
  await s3().send(
    new PutObjectCommand({
      Bucket: getConfig().support.auditExportBucket,
      Key: key,
      Body: `${lines.join('\n')}${lines.length > 0 ? '\n' : ''}`,
      ContentType: 'application/x-ndjson',
    }),
  );
  log.info({ key, records: lines.length }, 'ledger-mutation hour exported');
  return { key, records: lines.length };
}
