/**
 * Split 09 — index bootstrap (monthly indices + aliases, §3.1) and the two SQS queues fed
 * by EventBridge rules (§7.1, plan D1 — 06's shipped shape, copied). All idempotent.
 */
import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
} from '@aws-sdk/client-sqs';
import { PutRuleCommand, PutTargetsCommand } from '@aws-sdk/client-eventbridge';
import { eventBridge, getConfig, sqs } from '@app/config';
import { log } from '@app/core';
import { monthlyIndexName, READ_ALIAS, TXN_INDEX_MAPPING, TXN_INDEX_SETTINGS, WRITE_ALIAS } from './mapping.ts';
import { osRequest } from './os-client.ts';

// Queue/rule names carry the config suffix so parallel test workers stay isolated ('' in prod).
const suffix = (): string => getConfig().readSide.queueSuffix;
export const INDEX_QUEUE = (): string => `read-side-index${suffix()}`;
export const INDEX_DLQ = (): string => `read-side-index-dlq${suffix()}`;
export const NOTIFY_QUEUE = (): string => `read-side-notify${suffix()}`;
export const NOTIFY_DLQ = (): string => `read-side-notify-dlq${suffix()}`;
export const READ_SIDE_MAX_RECEIVES = 5;

/**
 * The indexed event types (plan D3) — the EventBridge rule pattern and the consumer filter.
 * merchant.payout.paid is NOT here: the money movement behind a payout is 05's saga, whose
 * cashout.* events carry the txnId; the 07 projection event has no transaction to index.
 */
export const INDEXED_TYPES: readonly string[] = [
  'transfer.completed',
  'topup.pending', 'topup.settled', 'topup.failed', 'topup.returned',
  'cashout.pending', 'cashout.settled', 'cashout.failed', 'cashout.returned',
  'merchant.payment.captured',
  'merchant.refund.created',
  'reversal.posted', // 10's future emission — the rule is ready
  // Split 14 (plan D9): each carries the txnId of a POSTED card movement. Authorizations are
  // not indexed — a pending card purchase is the cards API's view, not a history row.
  'card.purchase.captured',
  'card.refund.posted',
  // Split 16 (plan D18): the chargeback credit and the representment debit, each a posted
  // card movement with its own header.
  'card.issuer_chargeback.filed',
  'card.issuer_chargeback.represented',
];

/** The notified event types (plan D3). */
export const NOTIFIED_TYPES: readonly string[] = [
  'transfer.completed',
  'topup.settled', 'topup.failed',
  'cashout.settled', 'cashout.failed', 'cashout.returned',
  'merchant.payment.captured',
  'merchant.refund.created',
  'merchant.payout.paid',
  'request.created', 'request.accepted', 'request.declined',
  'risk.account_frozen',
  'dispute.opened', 'dispute.resolved', 'reversal.posted',
  'statement.ready',
  // Split 14 (plan D9): the cardholder hears about every decision and every refund.
  'card.authorization.approved', 'card.authorization.declined', 'card.refund.posted',
  // Split 16 (plan D18).
  'card.issuer_chargeback.filed', 'card.issuer_chargeback.represented',
];

async function queueArn(queueUrl: string): Promise<string> {
  const out = await sqs().send(
    new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] }),
  );
  const arn = out.Attributes?.QueueArn;
  if (arn === undefined) throw new Error(`no ARN for ${queueUrl}`);
  return arn;
}

async function ensureQueuePair(main: string, dlq: string): Promise<string> {
  const d = await sqs().send(new CreateQueueCommand({ QueueName: dlq }));
  if (d.QueueUrl === undefined) throw new Error('DLQ creation returned no URL');
  const dlqArn = await queueArn(d.QueueUrl);
  const m = await sqs().send(
    new CreateQueueCommand({
      QueueName: main,
      Attributes: {
        VisibilityTimeout: '10',
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: dlqArn,
          maxReceiveCount: READ_SIDE_MAX_RECEIVES,
        }),
      },
    }),
  );
  if (m.QueueUrl === undefined) throw new Error('queue creation returned no URL');
  return queueArn(m.QueueUrl);
}

async function ensureRule(name: string, types: readonly string[], targetArn: string, targetId: string): Promise<void> {
  const busName = getConfig().outbox.busName;
  await eventBridge().send(
    new PutRuleCommand({
      Name: name,
      EventBusName: busName,
      EventPattern: JSON.stringify({ source: ['wallet'], 'detail-type': [...types] }),
      State: 'ENABLED',
    }),
  );
  await eventBridge().send(
    new PutTargetsCommand({ Rule: name, EventBusName: busName, Targets: [{ Id: targetId, Arn: targetArn }] }),
  );
}

export async function ensureReadSideQueues(): Promise<void> {
  const indexArn = await ensureQueuePair(INDEX_QUEUE(), INDEX_DLQ());
  const notifyArn = await ensureQueuePair(NOTIFY_QUEUE(), NOTIFY_DLQ());
  // Two rules on purpose (§7.1): a poisoned notification must not stall indexing and an
  // OpenSearch outage must not stop notifications.
  await ensureRule(`read-side-index-rule${suffix()}`, INDEXED_TYPES, indexArn, 'read-side-index-queue');
  await ensureRule(`read-side-notify-rule${suffix()}`, NOTIFIED_TYPES, notifyArn, 'read-side-notify-queue');
  log.info({}, 'read-side queues + rules ensured');
}

export async function readSideQueueUrl(name: string): Promise<string> {
  const { QueueUrl } = await sqs().send(new GetQueueUrlCommand({ QueueName: name }));
  if (QueueUrl === undefined) throw new Error(`queue ${name} does not exist`);
  return QueueUrl;
}

/**
 * §3.1 topology: the month's concrete index plus read/write aliases. Pre-creates the NEXT
 * month too (§8.4: auto-create is a silent dynamic-mapping index — worse than a page).
 */
export async function ensureMonthlyIndices(now: Date = new Date(), version = 'v1'): Promise<void> {
  const cfg = getConfig().readSide;
  const months = [now, new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))];
  for (const month of months) {
    const name = monthlyIndexName(version, month.toISOString());
    const head = await osRequest('HEAD', `/${name}`);
    if (head.status === 200) continue;
    const res = await osRequest('PUT', `/${name}`, {
      settings: TXN_INDEX_SETTINGS(cfg.osShards, cfg.osReplicas),
      mappings: TXN_INDEX_MAPPING,
      aliases: { [READ_ALIAS]: {} },
    });
    if (res.status !== 200 && !JSON.stringify(res.json).includes('resource_already_exists')) {
      throw new Error(`index create failed for ${name}: ${JSON.stringify(res.json)}`);
    }
  }
  // The write alias points at the CURRENT month only.
  const current = monthlyIndexName(version, now.toISOString());
  await osRequest('POST', '/_aliases', {
    actions: [
      { remove: { index: `wallet_txn-${version}-*`, alias: WRITE_ALIAS } },
      { add: { index: current, alias: WRITE_ALIAS } },
    ],
  });
}
