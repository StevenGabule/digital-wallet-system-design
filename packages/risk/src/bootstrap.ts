/**
 * Split 06 §6.8 — the risk-scoring queue, its DLQ (maxReceiveCount 5), and the EventBridge
 * rule routing the four consumed event types from the outbox bus. Idempotent.
 */
import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
} from '@aws-sdk/client-sqs';
import { PutRuleCommand, PutTargetsCommand } from '@aws-sdk/client-eventbridge';
import { eventBridge, getConfig, sqs } from '@app/config';
import { log } from '@app/core';
import { RISK_DLQ, RISK_MAX_RECEIVES, RISK_QUEUE } from './consumer.ts';

async function queueArn(queueUrl: string): Promise<string> {
  const out = await sqs().send(
    new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] }),
  );
  const arn = out.Attributes?.QueueArn;
  if (arn === undefined) throw new Error(`no ARN for ${queueUrl}`);
  return arn;
}

export async function ensureRiskQueues(): Promise<void> {
  const dlq = await sqs().send(new CreateQueueCommand({ QueueName: RISK_DLQ }));
  if (dlq.QueueUrl === undefined) throw new Error('DLQ creation returned no URL');
  const dlqArn = await queueArn(dlq.QueueUrl);

  const main = await sqs().send(
    new CreateQueueCommand({
      QueueName: RISK_QUEUE,
      Attributes: {
        VisibilityTimeout: '5',
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: dlqArn,
          maxReceiveCount: RISK_MAX_RECEIVES,
        }),
      },
    }),
  );
  if (main.QueueUrl === undefined) throw new Error('queue creation returned no URL');
  const mainArn = await queueArn(main.QueueUrl);

  // Route the consumed types from the outbox bus (§7): detail-type = event type.
  await eventBridge().send(
    new PutRuleCommand({
      Name: 'risk-scoring-rule',
      EventBusName: getConfig().outbox.busName,
      EventPattern: JSON.stringify({
        source: ['wallet'],
        'detail-type': [
          'transfer.completed',
          'topup.completed',
          'withdrawal.completed',
          'payment.completed',
        ],
      }),
      State: 'ENABLED',
    }),
  );
  await eventBridge().send(
    new PutTargetsCommand({
      Rule: 'risk-scoring-rule',
      EventBusName: getConfig().outbox.busName,
      Targets: [{ Id: 'risk-scoring-queue', Arn: mainArn }],
    }),
  );
  log.info({ count: RISK_MAX_RECEIVES }, 'risk queues + rule ensured');
}

/** Test/ops helper: the queue URL for direct SendMessage. */
export async function riskQueueUrl(name: string = RISK_QUEUE): Promise<string> {
  const { QueueUrl } = await sqs().send(new GetQueueUrlCommand({ QueueName: name }));
  if (QueueUrl === undefined) throw new Error(`queue ${name} does not exist`);
  return QueueUrl;
}
