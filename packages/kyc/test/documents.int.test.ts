/**
 * §6.4 — the presigned-POST document flow against real LocalStack S3: the policy enforces
 * size, exact content type and SSE-KMS BEFORE the bytes land; `complete` verifies via
 * HeadObject; the sweeper frees slots on the controllable clock.
 */
import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  GetBucketLifecycleConfigurationCommand,
  GetBucketVersioningCommand,
  GetObjectLockConfigurationCommand,
} from '@aws-sdk/client-s3';
import { getConfig, s3 } from '@app/config';
import { TestClock } from '@app/clock';
import { ConflictError } from '@app/core';
import { useTestSchema } from '@app/test-support';
import {
  completeDocumentUpload,
  requestDocumentUpload,
  sweepAbandonedUploads,
} from '../src/documents.ts';
import { ensureKycResources } from '../src/bootstrap.ts';
import { seedProfile } from './helpers.ts';
import type { PresignedPost } from '../src/types.ts';

const db = useTestSchema();

beforeAll(async () => {
  await ensureKycResources();
});

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

async function postToS3(
  upload: PresignedPost,
  bytes: Buffer,
  overrides: Record<string, string | undefined> = {},
): Promise<Response> {
  const form = new FormData();
  const fields: Record<string, string | undefined> = {
    ...upload.fields,
    'x-amz-checksum-sha256': createHash('sha256').update(bytes).digest('base64'),
    ...overrides,
  };
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) form.append(k, v);
  }
  form.append('file', new Blob([new Uint8Array(bytes)], { type: fields['Content-Type'] ?? '' }));
  return fetch(upload.url, { method: 'POST', body: form });
}

describe('presigned POST policy', () => {
  it('accepts a compliant upload, and complete records size + checksum', async () => {
    const clock = new TestClock(new Date('2026-07-01T00:00:00Z'));
    const subject = await seedProfile(db);
    const { documentId, upload } = await requestDocumentUpload(subject, 'selfie', 'image/png', {
      clock,
    });
    expect(upload.fields['x-amz-server-side-encryption']).toBe('aws:kms');

    const res = await postToS3(upload, PNG);
    expect(res.status, await res.clone().text()).toBeLessThan(300);

    const done = await completeDocumentUpload(subject, documentId, { clock });
    expect(done).toMatchObject({ documentId, state: 'uploaded', byteSize: PNG.length });

    const { rows } = await db.pool.query<{ sha256: Buffer; byte_size: number }>(
      `SELECT sha256, byte_size FROM kyc_documents WHERE id = $1`,
      [documentId],
    );
    expect(Buffer.from(rows[0]?.sha256 ?? Buffer.alloc(0))).toEqual(
      createHash('sha256').update(PNG).digest(),
    );
    // Retrying complete is 409 document_already_uploaded — safe, not idempotent-silent.
    await expect(completeDocumentUpload(subject, documentId, { clock })).rejects.toThrow(
      /already/,
    );
  });

  it('rejects an oversized upload at S3 (16 MB → EntityTooLarge)', async () => {
    const clock = new TestClock(new Date('2026-07-01T00:00:00Z'));
    const subject = await seedProfile(db);
    const { upload } = await requestDocumentUpload(subject, 'passport', 'image/jpeg', { clock });
    const res = await postToS3(upload, Buffer.alloc(16 * 1024 * 1024, 1));
    expect(res.ok).toBe(false);
    expect(await res.text()).toMatch(/EntityTooLarge|exceeds/i);
  });

  it('rejects a disallowed content type and a missing SSE-KMS header', async () => {
    const clock = new TestClock(new Date('2026-07-01T00:00:00Z'));
    const subject = await seedProfile(db);
    const { upload } = await requestDocumentUpload(subject, 'selfie', 'image/png', { clock });

    const wrongType = await postToS3(upload, PNG, { 'Content-Type': 'text/html' });
    expect(wrongType.ok).toBe(false);

    const noSse = await postToS3(upload, PNG, {
      'x-amz-server-side-encryption': undefined,
      'x-amz-server-side-encryption-aws-kms-key-id': undefined,
    });
    expect(noSse.ok).toBe(false);
  });
});

describe('document lifecycle', () => {
  it('complete on an object that never landed → 409 upload_not_found_in_storage', async () => {
    const clock = new TestClock(new Date('2026-07-01T00:00:00Z'));
    const subject = await seedProfile(db);
    const { documentId } = await requestDocumentUpload(subject, 'selfie', 'image/png', { clock });
    const err = await completeDocumentUpload(subject, documentId, { clock }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as ConflictError).code).toBe('upload_not_found_in_storage');
  });

  it('complete after the window → 409 upload_window_expired', async () => {
    const clock = new TestClock(new Date('2026-07-01T00:00:00Z'));
    const subject = await seedProfile(db);
    const { documentId } = await requestDocumentUpload(subject, 'selfie', 'image/png', { clock });
    clock.advance(16 * 60_000);
    const err = await completeDocumentUpload(subject, documentId, { clock }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as ConflictError).code).toBe('upload_window_expired');
  });

  it('the 24h sweep abandons stale rows and frees the slot (TestClock)', async () => {
    const clock = new TestClock(new Date('2026-07-01T00:00:00Z'));
    const subject = await seedProfile(db);
    await requestDocumentUpload(subject, 'selfie', 'image/png', { clock });
    expect(await sweepAbandonedUploads(clock)).toBe(0);
    clock.advance(25 * 3600_000);
    expect(await sweepAbandonedUploads(clock)).toBe(1);
    // Slot freed: the same docType can be requested again.
    await expect(
      requestDocumentUpload(subject, 'selfie', 'image/png', { clock }),
    ).resolves.toBeDefined();
  });

  it('concurrent requests for one slot: one 201, one 409 document_slot_taken', async () => {
    const clock = new TestClock(new Date('2026-07-01T00:00:00Z'));
    const subject = await seedProfile(db);
    const results = await Promise.all(
      [0, 1].map(() =>
        requestDocumentUpload(subject, 'proof_of_address', 'application/pdf', { clock }).then(
          () => 'ok' as const,
          (e: unknown) => e,
        ),
      ),
    );
    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    const err = results.find((r) => r !== 'ok');
    expect((err as ConflictError).code).toBe('document_slot_taken');
  });
});

describe('bucket posture', () => {
  it('versioning, object lock and the three-stage lifecycle are configured', async () => {
    const bucket = getConfig().kyc.docsBucket;
    const versioning = await s3().send(new GetBucketVersioningCommand({ Bucket: bucket }));
    expect(versioning.Status).toBe('Enabled');

    const lock = await s3().send(new GetObjectLockConfigurationCommand({ Bucket: bucket }));
    expect(lock.ObjectLockConfiguration?.ObjectLockEnabled).toBe('Enabled');

    const lifecycle = await s3().send(
      new GetBucketLifecycleConfigurationCommand({ Bucket: bucket }),
    );
    const transitions = lifecycle.Rules?.[0]?.Transitions ?? [];
    expect(transitions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ Days: 30, StorageClass: 'GLACIER_IR' }),
        expect.objectContaining({ Days: 365, StorageClass: 'GLACIER' }),
      ]),
    );
  });
});
