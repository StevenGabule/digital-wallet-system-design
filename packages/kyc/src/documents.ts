/**
 * Split 03 §6.4 — document upload by presigned POST. No document byte ever transits this
 * service on the upload path: the client POSTs straight to S3 under a policy that enforces
 * size, exact content type and SSE-KMS before the bytes land.
 */
import { createHash } from 'node:crypto';
import { GetObjectCommand, HeadObjectCommand, NotFound } from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import type { Clock } from '@app/clock';
import { getConfig, s3 } from '@app/config';
import { AppError, ConflictError, newId, ValidationError } from '@app/core';
import { query, withTransaction } from '@app/db';
import { PgErrorCode } from '@app/db';
import { SubjectNotFoundError } from './errors.ts';
import {
  DOC_CONTENT_TYPES,
  KYC_DOC_TYPES,
  type DocContentType,
  type KycDocType,
  type PresignedPost,
  type SubjectId,
} from './types.ts';

export const MAX_DOC_BYTES = 15_728_640; // 15 MiB
const UPLOAD_WINDOW_SEC = 900; // 15 minutes
const ABANDON_AFTER_MS = 24 * 3600_000;

interface DocRow {
  id: string;
  subject_id: string;
  state: 'awaiting_upload' | 'uploaded' | 'abandoned';
  s3_bucket: string;
  s3_key: string;
  content_type: string;
  upload_expires_at: Date;
}

export async function requestDocumentUpload(
  subjectId: SubjectId,
  docType: KycDocType,
  contentType: string,
  deps: { clock: Clock },
): Promise<{ documentId: string; upload: PresignedPost; expiresAt: Date }> {
  if (!KYC_DOC_TYPES.includes(docType)) {
    throw new ConflictError('unsupported_document_type', 'unsupported document type');
  }
  if (!DOC_CONTENT_TYPES.includes(contentType as DocContentType)) {
    throw new ValidationError('contentType must be image/jpeg, image/png or application/pdf');
  }

  const { rows } = await query<{ attempt: number; status: string }>(
    `SELECT attempt, status FROM kyc_profiles WHERE subject_id = $1`,
    [subjectId],
  );
  const profile = rows[0];
  if (profile === undefined) throw new SubjectNotFoundError(subjectId);
  // §6.2's blocks table: uploads are for subjects still assembling evidence. (manual_review
  // accepts any docType — the review's requested set is not modelled; recorded in the plan.)
  if (!['unverified', 'manual_review'].includes(profile.status)) {
    throw new ConflictError('invalid_state_transition', 'documents cannot be submitted now');
  }

  const documentId = newId('kyd');
  const bucket = getConfig().kyc.docsBucket;
  const key = `kyc/${subjectId}/${profile.attempt}/${documentId}`; // no PII in the key
  const kmsAlias = getConfig().kyc.kmsKeyAlias;
  const expiresAt = new Date(deps.clock.nowMs() + UPLOAD_WINDOW_SEC * 1000);

  const post = await createPresignedPost(s3(), {
    Bucket: bucket,
    Key: key,
    Conditions: [
      ['content-length-range', 1, MAX_DOC_BYTES],
      ['eq', '$Content-Type', contentType],
      ['eq', '$x-amz-server-side-encryption', 'aws:kms'],
      ['eq', '$x-amz-server-side-encryption-aws-kms-key-id', kmsAlias],
      // Required (any value): S3 itself verifies the digest against the bytes, so
      // `complete` can trust HeadObject instead of re-reading the object.
      ['starts-with', '$x-amz-checksum-sha256', ''],
    ],
    Fields: {
      'Content-Type': contentType,
      'x-amz-server-side-encryption': 'aws:kms',
      'x-amz-server-side-encryption-aws-kms-key-id': kmsAlias,
    },
    Expires: UPLOAD_WINDOW_SEC,
  });

  try {
    await query(
      `INSERT INTO kyc_documents
         (id, subject_id, attempt, doc_type, state, s3_bucket, s3_key, content_type, upload_expires_at)
       VALUES ($1, $2, $3, $4, 'awaiting_upload', $5, $6, $7, $8)`,
      [documentId, subjectId, profile.attempt, docType, bucket, key, contentType, expiresAt],
    );
  } catch (e) {
    const cause = (e as { code?: string; constraint?: string });
    if (
      cause.code === (PgErrorCode.UniqueViolation as string) &&
      cause.constraint === 'kyc_doc_slot_uniq'
    ) {
      throw new ConflictError('document_slot_taken', 'a document of this type is already in flight');
    }
    throw e;
  }

  return { documentId, upload: { url: post.url, fields: post.fields }, expiresAt };
}

/** HeadObject checksum when S3 carries it; a bounded GET+hash otherwise (LocalStack CE). */
async function objectSha256(bucket: string, key: string): Promise<Buffer> {
  const head = await s3().send(
    new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: 'ENABLED' }),
  );
  if (head.ChecksumSHA256 !== undefined) return Buffer.from(head.ChecksumSHA256, 'base64');
  const got = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const bytes = await got.Body?.transformToByteArray();
  if (bytes === undefined) throw new Error('GetObject returned no body');
  return createHash('sha256').update(bytes).digest();
}

export async function completeDocumentUpload(
  subjectId: SubjectId,
  documentId: string,
  deps: { clock: Clock },
): Promise<{ documentId: string; state: 'uploaded'; byteSize: number }> {
  const { rows } = await query<DocRow>(
    `SELECT id, subject_id, state, s3_bucket, s3_key, content_type, upload_expires_at
       FROM kyc_documents WHERE id = $1 AND subject_id = $2`,
    [documentId, subjectId],
  );
  const doc = rows[0];
  if (doc === undefined) {
    throw new AppError({ code: 'document_not_found', httpStatus: 404, message: 'no such document' });
  }
  if (doc.state === 'uploaded') {
    throw new ConflictError('document_already_uploaded', 'this document is already complete');
  }
  if (doc.state === 'abandoned' || deps.clock.nowMs() > doc.upload_expires_at.getTime()) {
    throw new ConflictError('upload_window_expired', 'the upload window has expired');
  }

  let byteSize: number;
  let contentType: string | undefined;
  try {
    const head = await s3().send(
      new HeadObjectCommand({ Bucket: doc.s3_bucket, Key: doc.s3_key }),
    );
    byteSize = head.ContentLength ?? 0;
    contentType = head.ContentType;
  } catch (e) {
    if (e instanceof NotFound || (e as { name?: string }).name === 'NotFound') {
      throw new ConflictError('upload_not_found_in_storage', 'no upload found for this document');
    }
    throw e;
  }

  // The S3 policy should have prevented these; catching them here catches a policy
  // regression (§8) — and abandons the row so the slot frees.
  if (byteSize < 1 || byteSize > MAX_DOC_BYTES || contentType !== doc.content_type) {
    await query(`UPDATE kyc_documents SET state = 'abandoned' WHERE id = $1`, [documentId]);
    throw new ConflictError('upload_not_found_in_storage', 'the stored object does not match the policy');
  }

  const sha = await objectSha256(doc.s3_bucket, doc.s3_key);
  await withTransaction(async (tx) => {
    await tx.query(
      `UPDATE kyc_documents
          SET state = 'uploaded', byte_size = $2, sha256 = $3, uploaded_at = now()
        WHERE id = $1 AND state = 'awaiting_upload'`,
      [documentId, byteSize, sha],
    );
  });

  return { documentId, state: 'uploaded', byteSize };
}

/**
 * §6.4 — rows never completed are swept `abandoned` 24 h past their upload window, freeing
 * the slot. Keyed on `upload_expires_at` (app-clock-stamped at request time, and what
 * `kyc_doc_sweep_idx` indexes) — comparing the DB-clock `created_at` against the app clock
 * would be two clocks in one predicate.
 */
export async function sweepAbandonedUploads(clock: Clock): Promise<number> {
  const cutoff = new Date(clock.nowMs() - ABANDON_AFTER_MS);
  const { rowCount } = await query(
    `UPDATE kyc_documents SET state = 'abandoned'
      WHERE state = 'awaiting_upload' AND upload_expires_at < $1`,
    [cutoff],
  );
  return rowCount ?? 0;
}
