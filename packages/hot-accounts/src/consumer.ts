/**
 * §6.3 — N identical replicas long-poll the SAME queue with no coordination and no account
 * affinity. SQS FIFO supplies the serialization: while a message for a MessageGroupId is in
 * flight, SQS delivers no other message for that group to anyone. `ref_id` uniqueness in the
 * ledger — not SQS — is the exactly-once fence; the 5-minute dedup window is a convenience.
 */
import {
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type Message,
} from '@aws-sdk/client-sqs';
import { sqs } from '@app/config';
import { AppError, counter, gauge, log, newId, runWithContext } from '@app/core';
import { query, withTransaction } from '@app/db';
import { postEntries, RefIdAlreadyPostedError } from '@app/ledger';
import { enqueueEvent } from '@app/outbox';
import { invalidateBalances } from './balance-cache.ts';
import { HOT_DLQ, HOT_QUEUE, hotQueueUrl } from './bootstrap.ts';
import { hasFinalizer, runFinalizer } from './finalizers.ts';
import { sendUnsentForGroup, writeHeader } from './post-routed.ts';
import type { HotWriteRow } from './types.ts';

const failedTotal = counter('hot_write_failed_total');
const latencyGauge = gauge('hot_write_latency_ms');
const depthGauge = gauge('hot_queue_depth');
const oldestAgeGauge = gauge('hot_queue_oldest_age_ms');
const dlqGauge = gauge('hot_dlq_depth');
const activeGauge = gauge('hot_accounts_active');

interface MessageBody {
  hotWriteId: string;
  refId: string;
  correlationId: string;
}

export interface ConsumeResult {
  received: number;
  posted: number;
  failed: number;
  demoted: number;
  redelivered: number;
}

async function loadRow(hotWriteId: string): Promise<HotWriteRow | undefined> {
  const { rows } = await query<HotWriteRow>('SELECT * FROM hot_writes WHERE id = $1', [hotWriteId]);
  return rows[0];
}

/**
 * §6.5 — reaching the marker proves the drain, with ONE narrowly scoped exception the queue
 * cannot see: a pre-marker command whose SendMessage crashed (§8 #8) is durably accepted
 * but not yet in any group, so FIFO order cannot cover it. The marker defers to it — the
 * sweeper re-sends it within HOT_ENQUEUE_RECOVERY_MS and the re-queued marker drains after.
 */
async function completeDemotion(row: HotWriteRow): Promise<'completed' | 'requeue'> {
  return withTransaction(
    async (tx) => {
      const acc = await tx.query<{ state: string; reason: string; drain_started_at: Date }>(
        `SELECT state::text AS state, reason::text AS reason, drain_started_at
           FROM hot_accounts WHERE account_id = $1 FOR UPDATE`,
        [row.message_group_id],
      );
      const unsent = await tx.query(
        `SELECT 1 FROM hot_writes
          WHERE message_group_id = $1 AND state = 'queued' AND enqueued_at IS NULL
            AND (created_at, id) < ($2, $3)
          LIMIT 1`,
        [row.message_group_id, row.created_at, row.id],
      );
      if (unsent.rows.length > 0) return 'requeue';
      const drained = await tx.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM hot_writes
          WHERE message_group_id = $1 AND state = 'posted' AND resolved_at >= $2`,
        [row.message_group_id, acc.rows[0]?.drain_started_at ?? row.created_at],
      );
      if (acc.rows[0]?.state === 'draining') {
        await tx.query(
          `UPDATE hot_accounts
              SET state = 'cold', demoted_at = now(), last_transition_at = now()
            WHERE account_id = $1`,
          [row.message_group_id],
        );
        await enqueueEvent(tx, {
          type: 'hot_account.demoted',
          aggregateId: row.message_group_id,
          payload: {
            accountId: row.message_group_id,
            reason: acc.rows[0].reason,
            drainedCount: Number(drained.rows[0]?.n ?? 0),
            occurredAt: new Date().toISOString(),
          },
        });
      }
      await tx.query(
        `UPDATE hot_writes SET state = 'posted', resolved_at = now() WHERE id = $1`,
        [row.id],
      );
      return 'completed';
    },
    { isolation: 'serializable' },
  );
}

/** The deferred marker goes to the BACK of its group. A fresh dedup id is required — the
 *  original send's `refId` dedup would swallow a resend inside the 5-minute window. */
async function requeueDrainMarker(
  queueUrl: string,
  row: HotWriteRow,
  body: MessageBody,
): Promise<void> {
  await sqs().send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify(body),
      MessageGroupId: row.message_group_id,
      MessageDeduplicationId: `${row.ref_id}-r${Date.now()}`,
    }),
  );
}

/** The §6.3 posting transaction: identical `postEntries`, identical legs, one process later. */
async function applyPosting(row: HotWriteRow): Promise<void> {
  await withTransaction(
    async (tx) => {
      await postEntries(tx, { refId: row.ref_id, legs: [...row.posting.legs] });
      if (row.posting.header !== null) await writeHeader(tx, row.posting.header, row.ref_id);
      for (const e of row.posting.events) await enqueueEvent(tx, e);
      await enqueueEvent(tx, {
        type: 'hot_write.posted',
        aggregateId: row.id,
        payload: {
          hotWriteId: row.id,
          refId: row.ref_id,
          transactionId: row.posting.header?.transactionId ?? null,
          accountIds: row.account_ids,
          queueLatencyMs: Date.now() - row.created_at.getTime(),
          occurredAt: new Date().toISOString(),
        },
      });
      await runFinalizer(tx, {
        kind: row.posting.kind,
        refId: row.ref_id,
        transactionId: row.posting.header?.transactionId ?? null,
        posting: row.posting,
        outcome: 'posted',
      });
      await tx.query(
        `UPDATE hot_writes SET state = 'posted', transaction_id = $2, resolved_at = now()
          WHERE id = $1`,
        [row.id, row.posting.header?.transactionId ?? null],
      );
    },
    { isolation: 'serializable' },
  );
  latencyGauge.set(Date.now() - row.created_at.getTime());
}

/** §8 #4 — deterministic poison is not retried; the group is never blocked by a failure
 *  that would fail again. */
async function recordFailure(row: HotWriteRow, code: string): Promise<void> {
  failedTotal.inc();
  await withTransaction(async (tx) => {
    const updated = await tx.query(
      `UPDATE hot_writes SET state = 'failed', failure_code = $2, resolved_at = now()
        WHERE id = $1 AND state = 'queued'`,
      [row.id, code],
    );
    // A concurrent replica already resolved it: no second event, no second finalize.
    if (updated.rowCount === 0) return;
    await enqueueEvent(tx, {
      type: 'hot_write.failed',
      aggregateId: row.id,
      payload: {
        hotWriteId: row.id,
        refId: row.ref_id,
        failureCode: code,
        accountIds: row.account_ids,
        occurredAt: new Date().toISOString(),
      },
    });
    await runFinalizer(tx, {
      kind: row.posting.kind,
      refId: row.ref_id,
      transactionId: null,
      posting: row.posting,
      outcome: 'failed',
      failureCode: code,
    });
  });
}

/**
 * One consumer round, callable directly by tests (10's `consumeChargebacksOnce` shape).
 * Messages in one batch come from DIFFERENT groups; each is processed and deleted
 * individually, so a replica dying mid-batch loses only its undeleted messages.
 */
export async function consumeHotWritesOnce(
  opts: { waitSeconds?: number; visibilityTimeout?: number; suppressDelete?: boolean } = {},
): Promise<ConsumeResult> {
  const queueUrl = await hotQueueUrl(HOT_QUEUE());
  const out = await sqs().send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: opts.waitSeconds ?? 0,
      MessageSystemAttributeNames: ['MessageGroupId'],
      ...(opts.visibilityTimeout !== undefined
        ? { VisibilityTimeout: opts.visibilityTimeout }
        : {}),
    }),
  );
  const messages = out.Messages ?? [];
  const result: ConsumeResult = {
    received: messages.length,
    posted: 0,
    failed: 0,
    demoted: 0,
    redelivered: 0,
  };
  // One receive batch can carry SEVERAL messages of one group, in order. An indeterminate
  // failure must stop the rest of that group THIS round too — processing the next message
  // past an unresolved one would break the ordering the FIFO exists to provide.
  const blockedGroups = new Set<string>();
  for (const message of messages) {
    const group = message.Attributes?.MessageGroupId;
    if (group !== undefined && blockedGroups.has(group)) continue;
    const ok = await consumeOne(queueUrl, message, result, opts.suppressDelete === true);
    if (!ok && group !== undefined) blockedGroups.add(group);
  }
  return result;
}

/** Best-effort: a failed delete only means a redelivery, which the state check and the
 *  ref_id fence absorb (§8 #1/#2). */
async function deleteMessage(queueUrl: string, message: Message, suppress: boolean): Promise<void> {
  if (suppress) return;
  try {
    await sqs().send(
      new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }),
    );
  } catch (err) {
    log.warn({ err }, 'hot-write DeleteMessage failed; redelivery will be absorbed');
  }
}

/** Returns false ONLY on an indeterminate outcome — the caller then holds back the rest of
 *  this message's group for the round, preserving per-group order. */
async function consumeOne(
  queueUrl: string,
  message: Message,
  result: ConsumeResult,
  suppressDelete: boolean,
): Promise<boolean> {
  if (message.Body === undefined || message.ReceiptHandle === undefined) return true;
  let body: MessageBody;
  try {
    body = JSON.parse(message.Body) as MessageBody;
  } catch {
    // Unparseable is deterministic poison with no row to record it on: delete, log.
    log.error({ body: message.Body }, 'hot-write message body unparseable; deleting');
    await deleteMessage(queueUrl, message, suppressDelete);
    return true;
  }

  // The consumer re-enters 01's RequestContext with the ACCEPTING request's correlation id
  // — the written contract in @app/ledger's docstring.
  return runWithContext(
    { correlationId: body.correlationId, requestId: newId('req') },
    async () => {
      const row = await loadRow(body.hotWriteId);
      if (row === undefined) {
        log.error({ hotWriteId: body.hotWriteId }, 'hot-write message names no row; deleting');
        await deleteMessage(queueUrl, message, suppressDelete);
        return true;
      }
      if (row.state !== 'queued') {
        // Already applied — redelivery after a crash between COMMIT and DeleteMessage (§8 #1).
        result.redelivered += 1;
        await deleteMessage(queueUrl, message, suppressDelete);
        return true;
      }

      if (row.posting.kind === 'drain_marker') {
        const outcome = await completeDemotion(row);
        if (outcome === 'requeue') {
          log.info(
            { accountId: row.message_group_id },
            'drain marker reached before a crashed pre-marker send; re-queued behind it',
          );
          // Front-run the sweeper so the recovered command enters the group BEFORE the
          // marker's copy — the §6.4 double-send is absorbed by dedup and the ref fence.
          await sendUnsentForGroup(row.message_group_id);
          await requeueDrainMarker(queueUrl, row, body);
          await deleteMessage(queueUrl, message, suppressDelete);
          return true;
        }
        result.demoted += 1;
        await deleteMessage(queueUrl, message, suppressDelete);
        return true;
      }

      if (row.posting.kind !== 'generic' && !hasFinalizer(row.posting.kind)) {
        // Wiring error, not data error: indeterminate, so a redeploy can still process it.
        log.error({ kind: row.posting.kind, hotWriteId: row.id }, 'no finalizer for kind');
        return false;
      }

      try {
        await applyPosting(row);
        result.posted += 1;
      } catch (e) {
        if (e instanceof RefIdAlreadyPostedError) {
          // §8 #2: two replicas held the same message past the visibility timeout; the other
          // one won the row lock. The DB is the fence — this is success.
          result.redelivered += 1;
          await deleteMessage(queueUrl, message, suppressDelete);
          return true;
        }
        if (e instanceof AppError && e.httpStatus < 500) {
          await recordFailure(row, e.code);
          result.failed += 1;
          await deleteMessage(queueUrl, message, suppressDelete);
          return true;
        }
        // Indeterminate (§8 #5): not deleted; redelivered up to maxReceiveCount, then DLQ.
        log.error({ err: e, hotWriteId: row.id }, 'hot write failed indeterminately');
        return false;
      }
      await deleteMessage(queueUrl, message, suppressDelete);
      await invalidateBalances(row.account_ids);
      return true;
    },
  );
}

/** §6.8 gauges, refreshed on the service tick and callable by tests. */
export async function updateHotGauges(): Promise<void> {
  const depth = await query<{ n: string; oldest_ms: string | null }>(
    `SELECT count(*)::text AS n,
            (EXTRACT(EPOCH FROM (now() - min(created_at))) * 1000)::bigint::text AS oldest_ms
       FROM hot_writes WHERE state = 'queued'`,
  );
  depthGauge.set(Number(depth.rows[0]?.n ?? 0));
  oldestAgeGauge.set(Number(depth.rows[0]?.oldest_ms ?? 0));

  const active = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM hot_accounts WHERE state <> 'cold'`,
  );
  activeGauge.set(Number(active.rows[0]?.n ?? 0));

  try {
    const dlq = await sqs().send(
      new GetQueueAttributesCommand({
        QueueUrl: await hotQueueUrl(HOT_DLQ()),
        AttributeNames: ['ApproximateNumberOfMessages'],
      }),
    );
    dlqGauge.set(Number(dlq.Attributes?.ApproximateNumberOfMessages ?? 0));
  } catch (err) {
    log.warn({ err }, 'hot DLQ depth unavailable');
  }
}
