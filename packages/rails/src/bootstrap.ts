/** Split 04 — the settlement-files bucket. Idempotent; called by infra/bootstrap and suites. */
import { BucketAlreadyOwnedByYou, CreateBucketCommand } from '@aws-sdk/client-s3';
import { getConfig, s3 } from '@app/config';

export async function ensureSettlementBucket(): Promise<void> {
  try {
    await s3().send(new CreateBucketCommand({ Bucket: getConfig().rails.settlementBucket }));
  } catch (e) {
    const name = (e as { name?: string }).name;
    if (!(e instanceof BucketAlreadyOwnedByYou) && name !== 'BucketAlreadyOwnedByYou') throw e;
  }
}
