/**
 * Split 10 plan D3 — the chargeback consumer over 05's shipped T11 relay. 06/09's queue
 * pattern: EventBridge rule → SQS + DLQ, idempotent by disputes_network_case_uniq.
 */
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
} from '@aws-sdk/client-sqs';
import { PutRuleCommand, PutTargetsCommand } from '@aws-sdk/client-eventbridge';
import { eventBridge, getConfig, sqs } from '@app/config';
import { log, type Money } from '@app/core';
import { withTransaction } from '@app/db';
import { ingestChargeback } from './disputes.ts';

const suffix = (): string => getConfig().readSide.queueSuffix;
export const CHARGEBACK_QUEUE = (): string => `support-chargebacks${suffix()}`;
const CHARGEBACK_DLQ = (): string => `support-chargebacks-dlq${suffix()}`;

export async function ensureSupportQueues(): Promise<void> {
  const dlq = await sqs().send(new CreateQueueCommand({ QueueName: CHARGEBACK_DLQ() }));
  const dlqAttrs = await sqs().send(
    new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl ?? '', AttributeNames: ['QueueArn'] }),
  );
  const main = await sqs().send(
    new CreateQueueCommand({
      QueueName: CHARGEBACK_QUEUE(),
      Attributes: {
        VisibilityTimeout: '10',
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: dlqAttrs.Attributes?.QueueArn,
          maxReceiveCount: 5,
        }),
      },
    }),
  );
  const mainAttrs = await sqs().send(
    new GetQueueAttributesCommand({ QueueUrl: main.QueueUrl ?? '', AttributeNames: ['QueueArn'] }),
  );
  const busName = getConfig().outbox.busName;
  await eventBridge().send(
    new PutRuleCommand({
      Name: `support-chargebacks-rule${suffix()}`,
      EventBusName: busName,
      EventPattern: JSON.stringify({ source: ['wallet'], 'detail-type': ['card.chargeback.opened'] }),
      State: 'ENABLED',
    }),
  );
  await eventBridge().send(
    new PutTargetsCommand({
      Rule: `support-chargebacks-rule${suffix()}`,
      EventBusName: busName,
      Targets: [{ Id: 'support-chargebacks-queue', Arn: mainAttrs.Attributes?.QueueArn ?? '' }],
    }),
  );
  log.info({}, 'support queues + rule ensured');
}

interface RelayDetail {
  eventId: string;
  type: string;
  occurredAt: string;
  payload: {
    refId?: string; txnId?: string; userId?: string; amountCents?: number;
    reasonCode?: string | null; providerEventId?: string; networkCaseId?: string;
  };
}

/** One consumer round, callable directly by tests. */
export async function consumeChargebacksOnce(
  opts: { waitSeconds?: number } = {},
): Promise<{ received: number; ingested: number }> {
  const { QueueUrl } = await sqs().send(new GetQueueUrlCommand({ QueueName: CHARGEBACK_QUEUE() }));
  if (QueueUrl === undefined) throw new Error('chargeback queue missing');
  const out = await sqs().send(
    new ReceiveMessageCommand({
      QueueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: opts.waitSeconds ?? 0,
    }),
  );
  let ingested = 0;
  const messages = out.Messages ?? [];
  for (const m of messages) {
    if (m.Body === undefined || m.ReceiptHandle === undefined) continue;
    let detail: RelayDetail | null = null;
    try {
      const parsed = JSON.parse(m.Body) as { detail?: RelayDetail } & RelayDetail;
      detail = parsed.detail ?? parsed;
    } catch {
      /* unparseable → delete below */
    }
    if (detail?.type === 'card.chargeback.opened' && typeof detail.payload.refId === 'string') {
      try {
        await withTransaction(
          (tx) =>
            ingestChargeback(tx, {
              providerEventId: detail?.payload.providerEventId ?? detail?.eventId ?? '',
              networkCaseId:
                detail?.payload.networkCaseId ?? detail?.payload.providerEventId ?? (detail?.eventId as string),
              originalRefId: detail?.payload.refId as string,
              txnId: detail?.payload.txnId ?? '',
              userId: detail?.payload.userId ?? '',
              amountCents: (detail?.payload.amountCents ?? 0) as Money,
              networkReasonCode: detail?.payload.reasonCode ?? 'chargeback',
              respondByAt: null,
              receivedAt: detail?.occurredAt ?? new Date().toISOString(),
            }),
          { isolation: 'serializable' },
        );
        ingested += 1;
      } catch (e) {
        log.warn({ err: e, eventId: detail.eventId }, 'chargeback ingestion left for redrive');
        continue; // redrive owns poison
      }
    }
    await sqs().send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: m.ReceiptHandle }));
  }
  return { received: messages.length, ingested };
}
