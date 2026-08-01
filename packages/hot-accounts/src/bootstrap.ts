/**
 * Split 12 §3 — the FIFO queue pair, idempotent, created by `infra/bootstrap.ts` and by
 * suites. `DeduplicationScope=messageGroup` + `FifoThroughputLimit=perMessageGroupId` is
 * high-throughput FIFO: ordering and the single-in-flight guarantee stay PER GROUP, so one
 * hot account's depth does not cap the queue's aggregate rate — without both, onboarding the
 * second hot account is a regression.
 */
import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
} from '@aws-sdk/client-sqs';
import { getConfig, sqs } from '@app/config';
import { log } from '@app/core';

// The worker suffix is INFIXED: SQS requires FIFO queue names to end in `.fifo`.
const suffix = (): string => getConfig().readSide.queueSuffix;
export const HOT_QUEUE = (): string => `wallet-hot-writes${suffix()}.fifo`;
export const HOT_DLQ = (): string => `wallet-hot-writes-dlq${suffix()}.fifo`;
export const HOT_MAX_RECEIVES = 5;

async function queueArn(queueUrl: string): Promise<string> {
  const out = await sqs().send(
    new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] }),
  );
  const arn = out.Attributes?.QueueArn;
  if (arn === undefined) throw new Error(`no ARN for ${queueUrl}`);
  return arn;
}

export async function ensureHotWriteQueues(): Promise<void> {
  const dlq = await sqs().send(
    new CreateQueueCommand({
      QueueName: HOT_DLQ(),
      Attributes: {
        FifoQueue: 'true',
        MessageRetentionPeriod: '1209600', // 14 d
      },
    }),
  );
  if (dlq.QueueUrl === undefined) throw new Error('hot DLQ creation returned no URL');
  const dlqArn = await queueArn(dlq.QueueUrl);

  const main = await sqs().send(
    new CreateQueueCommand({
      QueueName: HOT_QUEUE(),
      Attributes: {
        FifoQueue: 'true',
        ContentBasedDeduplication: 'false',
        DeduplicationScope: 'messageGroup',
        FifoThroughputLimit: 'perMessageGroupId',
        VisibilityTimeout: '30',
        MessageRetentionPeriod: '345600', // 4 d
        ReceiveMessageWaitTimeSeconds: '20',
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: dlqArn,
          maxReceiveCount: HOT_MAX_RECEIVES,
        }),
      },
    }),
  );
  if (main.QueueUrl === undefined) throw new Error('hot queue creation returned no URL');
  log.info({ queue: HOT_QUEUE() }, 'hot-write FIFO queues ensured');
}

export async function hotQueueUrl(name: string): Promise<string> {
  const { QueueUrl } = await sqs().send(new GetQueueUrlCommand({ QueueName: name }));
  if (QueueUrl === undefined) throw new Error(`queue ${name} does not exist`);
  return QueueUrl;
}
