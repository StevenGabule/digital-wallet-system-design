/**
 * Split 03 — LocalStack/AWS resources the split assumes exist: the `alias/wallet-pii` KMS
 * key and the KYC documents bucket (§6.4: versioning on, public access blocked, SSE-KMS by
 * default, Object Lock, Standard → Glacier IR at day 30 → Glacier FR at day 365).
 *
 * Idempotent by construction; `infra/bootstrap.ts` calls this and test suites may call it
 * in a beforeAll.
 */
import {
  AlreadyExistsException,
  CreateAliasCommand,
  CreateKeyCommand,
  DescribeKeyCommand,
  NotFoundException,
} from '@aws-sdk/client-kms';
import {
  BucketAlreadyOwnedByYou,
  CreateBucketCommand,
  PutBucketEncryptionCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketVersioningCommand,
  PutPublicAccessBlockCommand,
} from '@aws-sdk/client-s3';
import { getConfig, kms, s3 } from '@app/config';
import { log } from '@app/core';

export async function ensureKycKmsKey(): Promise<void> {
  const alias = getConfig().kyc.kmsKeyAlias;
  try {
    await kms().send(new DescribeKeyCommand({ KeyId: alias }));
    return;
  } catch (e) {
    if (!(e instanceof NotFoundException)) throw e;
  }
  const created = await kms().send(
    new CreateKeyCommand({ Description: 'wallet PII envelope key (split 03)' }),
  );
  const keyId = created.KeyMetadata?.KeyId;
  if (keyId === undefined) throw new Error('CreateKey returned no KeyId');
  try {
    await kms().send(new CreateAliasCommand({ AliasName: alias, TargetKeyId: keyId }));
  } catch (e) {
    // Two concurrent test workers both passed the DescribeKey probe: the loser's alias
    // already points at the winner's key. Same shape as 0003's concurrent CREATE ROLE.
    if (!(e instanceof AlreadyExistsException)) throw e;
  }
  log.info({ alias }, 'kyc kms key created');
}

export async function ensureKycDocsBucket(): Promise<void> {
  const bucket = getConfig().kyc.docsBucket;
  const kmsAlias = getConfig().kyc.kmsKeyAlias;
  try {
    await s3().send(
      new CreateBucketCommand({ Bucket: bucket, ObjectLockEnabledForBucket: true }),
    );
    log.info({ bucket }, 'kyc docs bucket created');
  } catch (e) {
    const name = (e as { name?: string }).name;
    if (!(e instanceof BucketAlreadyOwnedByYou) && name !== 'BucketAlreadyOwnedByYou') throw e;
  }
  await s3().send(
    new PutBucketVersioningCommand({
      Bucket: bucket,
      VersioningConfiguration: { Status: 'Enabled' },
    }),
  );
  await s3().send(
    new PutPublicAccessBlockCommand({
      Bucket: bucket,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    }),
  );
  await s3().send(
    new PutBucketEncryptionCommand({
      Bucket: bucket,
      ServerSideEncryptionConfiguration: {
        Rules: [
          {
            ApplyServerSideEncryptionByDefault: {
              SSEAlgorithm: 'aws:kms',
              KMSMasterKeyID: kmsAlias,
            },
            BucketKeyEnabled: true,
          },
        ],
      },
    }),
  );
  // §6.4's three-stage lifecycle. Deep Archive is excluded deliberately: its retrieval
  // latency exceeds any review or dispute SLA.
  await s3().send(
    new PutBucketLifecycleConfigurationCommand({
      Bucket: bucket,
      LifecycleConfiguration: {
        Rules: [
          {
            ID: 'kyc-doc-tiering',
            Status: 'Enabled',
            Filter: { Prefix: 'kyc/' },
            Transitions: [
              { Days: 30, StorageClass: 'GLACIER_IR' },
              { Days: 365, StorageClass: 'GLACIER' },
            ],
          },
        ],
      },
    }),
  );
}

export async function ensureKycResources(): Promise<void> {
  await ensureKycKmsKey();
  await ensureKycDocsBucket();
}
