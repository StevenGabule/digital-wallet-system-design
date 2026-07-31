/**
 * Split 09 §6.3 — the indexer. At-least-once in, idempotent out: document `_id` derived
 * from the event, `event_seq` as the external version, so a replay or an out-of-order
 * stale delivery answers 409 version_conflict — counted, treated as indexed.
 */
import { DeleteMessageBatchCommand, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
import { redis, sqs } from '@app/config';
import { log } from '@app/core';
import { INDEX_QUEUE, INDEXED_TYPES, readSideQueueUrl } from './bootstrap.ts';
import { enrichEvents, type RawIndexableEvent } from './enrich.ts';
import { osBulkNdjson } from './os-client.ts';
import { projectEvent } from './project.ts';
import type { TxnDoc } from './types.ts';

export interface IndexResult {
  readonly indexed: number;
  readonly versionConflicts: number;
  readonly failed: readonly { id: string; reason: string }[];
}

interface BulkItem {
  index?: { _id?: string; status?: number; error?: { type?: string; reason?: string } };
}

/** NDJSON bulk with external versioning. 409 = duplicate/stale redelivery = success. */
export async function indexBatch(docs: readonly TxnDoc[]): Promise<IndexResult> {
  if (docs.length === 0) return { indexed: 0, versionConflicts: 0, failed: [] };
  const lines: string[] = [];
  for (const d of docs) {
    lines.push(
      JSON.stringify({
        index: {
          _index: d.index,
          _id: d._id,
          routing: d.routing,
          version: d.version,
          version_type: 'external',
        },
      }),
      JSON.stringify(d.body),
    );
  }
  const res = await osBulkNdjson(lines);
  const items = (res.json.items as BulkItem[] | undefined) ?? [];
  let indexed = 0;
  let versionConflicts = 0;
  const failed: { id: string; reason: string }[] = [];
  items.forEach((item, i) => {
    const op = item.index;
    const status = op?.status ?? 0;
    if (status === 200 || status === 201) indexed += 1;
    else if (status === 409) versionConflicts += 1;
    else {
      failed.push({
        id: op?._id ?? docs[i]?._id ?? '?',
        reason: `${op?.error?.type ?? status}: ${op?.error?.reason ?? 'bulk item failed'}`,
      });
    }
  });
  return { indexed, versionConflicts, failed };
}

const LAG_GAUGE_KEY = 'readside:lag:p99';
const LAG_GAUGE_TTL_S = 30;

export const page1CacheKey = (walletId: string): string => `readside:hist:${walletId}:p1`;

interface RawMessage {
  readonly receiptHandle: string;
  readonly event: RawIndexableEvent;
}

function parseMessage(body: string): RawIndexableEvent | null {
  try {
    const parsed = JSON.parse(body) as { detail?: Record<string, unknown> } & Record<string, unknown>;
    // The EventBridge → SQS target wraps our detail; direct SendMessage tests post it raw.
    const d = (parsed.detail ?? parsed) as Record<string, unknown>;
    if (typeof d.eventId !== 'string' || typeof d.type !== 'string') return null;
    return {
      eventId: d.eventId,
      eventSeq: typeof d.eventSeq === 'number' ? d.eventSeq : NaN,
      type: d.type,
      occurredAt: typeof d.occurredAt === 'string' ? d.occurredAt : '',
      payload: (d.payload ?? {}) as Record<string, unknown>,
    };
  } catch {
    return null;
  }
}

export interface ConsumeOutcome {
  readonly received: number;
  readonly indexed: number;
  readonly versionConflicts: number;
  readonly dlq: number;
}

/**
 * One consumer round, callable directly by tests. §6.3's loop: receive → enrich → project
 * → bulk → stamp lag gauge → invalidate page-1 keys → delete what succeeded. Failed bulk
 * items leave their messages on the queue (redrive owns poison).
 */
export async function consumeIndexerOnce(opts: { waitSeconds?: number } = {}): Promise<ConsumeOutcome> {
  const queueUrl = await readSideQueueUrl(INDEX_QUEUE());
  const out = await sqs().send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: opts.waitSeconds ?? 0,
    }),
  );
  const messages = out.Messages ?? [];
  if (messages.length === 0) return { received: 0, indexed: 0, versionConflicts: 0, dlq: 0 };

  const raw: RawMessage[] = [];
  const deletable: string[] = [];
  for (const m of messages) {
    if (m.Body === undefined || m.ReceiptHandle === undefined) continue;
    const event = parseMessage(m.Body);
    if (event === null || !INDEXED_TYPES.includes(event.type)) {
      deletable.push(m.ReceiptHandle); // not ours / unparseable-but-harmless: drop
      continue;
    }
    raw.push({ receiptHandle: m.ReceiptHandle, event });
  }

  let indexed = 0;
  let versionConflicts = 0;
  let dlq = 0;
  if (raw.length > 0) {
    const enriched = await enrichEvents(raw.map((r) => r.event));
    const indexedAt = new Date().toISOString();
    const docsByEvent = new Map<string, TxnDoc[]>();
    for (const r of raw) {
      const normalized = enriched.get(r.event.eventId);
      if (normalized === null || normalized === undefined) {
        // §7.2: a partial envelope is never guessed at. Leave it — redrive DLQs it.
        dlq += 1;
        log.warn({ eventId: r.event.eventId, type: r.event.type }, 'unenrichable event left for redrive');
        continue;
      }
      try {
        docsByEvent.set(r.event.eventId, [...projectEvent(normalized, indexedAt)]);
      } catch (e) {
        dlq += 1;
        log.warn({ err: e, eventId: r.event.eventId }, 'projection rejected event; left for redrive');
      }
    }

    const docs = [...docsByEvent.values()].flat();
    const result = await indexBatch(docs);
    indexed = result.indexed;
    versionConflicts = result.versionConflicts;
    const failedIds = new Set(result.failed.map((f) => f.id));

    let worstLagMs = 0;
    const touchedWallets = new Set<string>();
    for (const r of raw) {
      const eventDocs = docsByEvent.get(r.event.eventId);
      if (eventDocs === undefined) continue; // the DLQ path above
      const anyFailed = eventDocs.some((d) => failedIds.has(d._id));
      if (anyFailed) continue; // leave on queue — 429/5xx retry, redrive owns poison
      deletable.push(r.receiptHandle);
      for (const d of eventDocs) touchedWallets.add(d.routing);
      const lag = Date.now() - Date.parse(r.event.occurredAt);
      if (Number.isFinite(lag)) worstLagMs = Math.max(worstLagMs, Math.max(0, lag));
    }

    try {
      const r = redis();
      if (!r.isOpen) await r.connect();
      await r.setEx(LAG_GAUGE_KEY, LAG_GAUGE_TTL_S, (worstLagMs / 1000).toFixed(1));
      // §6.2: the indexer invalidates, TTL is only the backstop — 12's discipline.
      if (touchedWallets.size > 0) await r.del([...touchedWallets].map(page1CacheKey));
    } catch (e) {
      log.warn({ err: e }, 'lag gauge / cache invalidation skipped (redis unavailable)');
    }
  }

  if (deletable.length > 0) {
    await sqs().send(
      new DeleteMessageBatchCommand({
        QueueUrl: queueUrl,
        Entries: deletable.map((h, i) => ({ Id: String(i), ReceiptHandle: h })),
      }),
    );
  }
  return { received: messages.length, indexed, versionConflicts, dlq };
}
