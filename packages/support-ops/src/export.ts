/**
 * Split 10 §3.7 — the hourly NDJSON export to Object-Locked S3: the recovery copy that says
 * what the record said if the in-database chain ever proves tampering.
 */
import {
  BucketAlreadyOwnedByYou,
  CreateBucketCommand,
  PutObjectCommand,
  PutPublicAccessBlockCommand,
} from '@aws-sdk/client-s3';
import { getConfig, s3 } from '@app/config';
import { getPool } from '@app/db';
import { log } from '@app/core';

export async function ensureAuditExportBucket(): Promise<void> {
  const bucket = getConfig().support.auditExportBucket;
  try {
    // Object Lock must be declared at creation; compliance-mode retention is deployment
    // config layered on top (§3.7).
    await s3().send(new CreateBucketCommand({ Bucket: bucket, ObjectLockEnabledForBucket: true }));
  } catch (e) {
    if (!(e instanceof BucketAlreadyOwnedByYou) && (e as { name?: string }).name !== 'BucketAlreadyOwnedByYou') {
      throw e;
    }
  }
  await s3().send(
    new PutPublicAccessBlockCommand({
      Bucket: bucket,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true,
      },
    }),
  );
}

/** Exports one clock-hour of audit records as NDJSON, keyed by the hour — idempotent. */
export async function exportAuditHour(hourStart: Date): Promise<{ key: string; records: number }> {
  const from = new Date(hourStart);
  from.setUTCMinutes(0, 0, 0);
  const to = new Date(from.getTime() + 3_600_000);
  const client = await getPool().connect();
  let lines: string[];
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE wallet_audit_reader');
    const { rows } = await client.query<{ doc: string }>(
      `SELECT row_to_json(a)::text AS doc FROM audit.support_actions a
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

  const key = `audit/${from.toISOString().slice(0, 13)}.ndjson`;
  await s3().send(
    new PutObjectCommand({
      Bucket: getConfig().support.auditExportBucket,
      Key: key,
      Body: `${lines.join('\n')}${lines.length > 0 ? '\n' : ''}`,
      ContentType: 'application/x-ndjson',
    }),
  );
  log.info({ key, records: lines.length }, 'audit hour exported');
  return { key, records: lines.length };
}
