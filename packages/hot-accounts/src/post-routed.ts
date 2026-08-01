/**
 * §6.4 — accept and enqueue, in the outbox's ordering for the outbox's reason: the durable
 * record commits first, the external effect derives from it, and a crash yields a duplicate
 * (collapsed by MessageDeduplicationId, then by ref_id), never a loss.
 */
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { sqs } from '@app/config';
import { correlationId, counter, log, type Money, newId } from '@app/core';
import { query, withTransaction, type Tx } from '@app/db';
import { postEntries, type PostingResult } from '@app/ledger';
import { enqueueEvent } from '@app/outbox';
import { invalidateBalances } from './balance-cache.ts';
import { HOT_QUEUE, hotQueueUrl } from './bootstrap.ts';
import { runFinalizer } from './finalizers.ts';
import { HotQueueUnavailableError, IneligiblePostingError } from './errors.ts';
import { routeFor } from './snapshot.ts';
import type { RoutedPosting, RoutedResult, StoredPosting, TransactionHeader } from './types.ts';

const sendFailed = counter('hot_enqueue_send_failed_total');

/** 02's `transactions` row, written by whichever process owns the posting transaction. */
export async function writeHeader(tx: Tx, header: TransactionHeader, refId: string): Promise<void> {
  await tx.query(
    `INSERT INTO transactions (id, type, status, initiator_id, counterparty_id, amount_cents, currency, ref_id, note)
     VALUES ($1, $2, 'completed', $3, $4, $5, $6, $7, $8)`,
    [
      header.transactionId,
      header.type,
      header.initiatorId,
      header.counterpartyId,
      header.amountCents,
      header.currency,
      refId,
      header.note,
    ],
  );
}

function toBalances(result: PostingResult): RoutedResult & { outcome: 'posted' } {
  const balances: Record<string, { availableCents: Money; pendingCents: Money }> = {};
  for (const [accountId, b] of result) {
    balances[accountId] = {
      availableCents: Number(
        b.balanceCents + (b.pendingCents < 0n ? b.pendingCents : 0n),
      ) as Money,
      pendingCents: Number(b.pendingCents) as Money,
    };
  }
  return { outcome: 'posted', refId: '', balances };
}

/** SendMessage + the enqueued_at stamp — steps 2 and 3 of §6.4, NEVER inside a transaction. */
export async function sendHotWriteMessage(row: {
  id: string;
  ref_id: string;
  message_group_id: string;
  correlation_id: string;
}): Promise<void> {
  const url = await hotQueueUrl(HOT_QUEUE());
  await sqs().send(
    new SendMessageCommand({
      QueueUrl: url,
      MessageBody: JSON.stringify({
        hotWriteId: row.id,
        refId: row.ref_id,
        correlationId: row.correlation_id,
      }),
      MessageGroupId: row.message_group_id,
      MessageDeduplicationId: row.ref_id,
    }),
  );
  await query(`UPDATE hot_writes SET enqueued_at = now() WHERE id = $1 AND enqueued_at IS NULL`, [
    row.id,
  ]);
}

/** After-commit send for rows a transaction just created (postRouted, beginDemotion). */
export async function sendUnsentForGroup(messageGroupId: string): Promise<void> {
  const { rows } = await query<{
    id: string;
    ref_id: string;
    message_group_id: string;
    correlation_id: string;
  }>(
    `SELECT id, ref_id, message_group_id, correlation_id FROM hot_writes
      WHERE message_group_id = $1 AND state = 'queued' AND enqueued_at IS NULL
      ORDER BY created_at`,
    [messageGroupId],
  );
  for (const row of rows) await sendHotWriteMessage(row);
}

/**
 * §4 — the one wrapper the two eligible call sites move to. Takes no `Tx`: a queued posting
 * runs inside a different process's transaction, so 12 owns the boundary rather than joining
 * one. Everything wanted inside the posting transaction must be declarable as data.
 */
export async function postRouted(p: RoutedPosting): Promise<RoutedResult> {
  if (p.legs.length === 0) throw new IneligiblePostingError('a routed posting needs legs');
  if (!p.refId.startsWith('ref_')) throw new IneligiblePostingError('refId must be ref_*');

  const accountIds = [...new Set(p.legs.map((l) => l.accountId))];
  const group = routeFor(accountIds);

  if (group === null) {
    // Direct — the snapshot flipped cold between the call site's check and here (§6.2:
    // staleness is safe in both directions). Identical work to the consumer's, one process
    // earlier.
    const result = await withTransaction(
      async (tx) => {
        const balances = await postEntries(tx, { refId: p.refId, legs: [...p.legs] });
        if (p.header !== null) await writeHeader(tx, p.header, p.refId);
        for (const e of p.events) await enqueueEvent(tx, e);
        await runFinalizer(tx, {
          kind: p.kind ?? 'generic',
          refId: p.refId,
          transactionId: p.header?.transactionId ?? null,
          posting: { kind: p.kind ?? 'generic', legs: p.legs, header: p.header, events: p.events },
          outcome: 'posted',
        });
        return balances;
      },
      { isolation: 'serializable' },
    );
    // §6.7: COMMIT → INCR + DEL, awaited before any response is written — same as the
    // consumer does after its commit.
    await invalidateBalances(accountIds);
    return { ...toBalances(result), refId: p.refId };
  }

  const hotWriteId = newId('hw');
  const stored: StoredPosting = {
    kind: p.kind ?? 'generic',
    legs: p.legs,
    header: p.header,
    events: p.events,
  };
  const row = {
    id: hotWriteId,
    ref_id: p.refId,
    message_group_id: group,
    correlation_id: correlationId(),
  };
  try {
    // Step 1: read committed, no ledger rows touched. A failure here is 503 with nothing
    // accepted; a crash after leaves a row on idx_hw_unsent for the sweeper.
    // `transaction_id` stays NULL until the consumer writes the header (§3) — a failed
    // write must never point at a transactions row that does not exist.
    await withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO hot_writes
           (id, ref_id, message_group_id, account_ids, posting, principal_id, correlation_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          row.id,
          row.ref_id,
          group,
          accountIds,
          JSON.stringify(stored),
          p.principalId,
          row.correlation_id,
        ],
      );
    });
  } catch (e) {
    // The INSERT's unique violation surfaces wrapped in TxRolledBack; look through it.
    const pgCode =
      (e as { code?: string }).code ?? ((e as { cause?: { code?: string } }).cause?.code ?? '');
    if (pgCode === '23505') {
      // ref_id UNIQUE — a duplicate postRouted is the same command, not a second one.
      // Return the row that already carries it, enqueueing nothing.
      const existing = await query<{ id: string; transaction_id: string | null }>(
        'SELECT id, transaction_id FROM hot_writes WHERE ref_id = $1',
        [p.refId],
      );
      const found = existing.rows[0];
      if (found !== undefined) {
        return {
          outcome: 'queued',
          hotWriteId: found.id,
          refId: p.refId,
          transactionId: found.transaction_id,
        };
      }
    }
    throw new HotQueueUnavailableError(e);
  }

  try {
    await sendHotWriteMessage(row);
  } catch (err) {
    // Step 2 failed with the row committed: not an error to the client — the sweeper owns
    // it and the 202 is honest (§6.4).
    sendFailed.inc();
    log.warn({ err, hotWriteId }, 'hot write accepted; SendMessage failed, sweeper will re-send');
  }

  return {
    outcome: 'queued',
    hotWriteId,
    refId: p.refId,
    transactionId: p.header?.transactionId ?? null,
  };
}

/**
 * §6.5 — after every routed-path write that retried, one INCR per participating account,
 * after the transaction, never inside it. Fire-and-forget: Redis down pauses auto-promotion
 * and nothing else.
 */
export async function recordContention(accountIds: readonly string[]): Promise<void> {
  try {
    const { hotRedis } = await import('./redis-client.ts');
    const r = await hotRedis();
    const epochMinute = Math.floor(Date.now() / 60_000);
    for (const accountId of accountIds) {
      const key = `hot:contention:${accountId}:${epochMinute}`;
      await r.incr(key);
      await r.expire(key, 180);
    }
  } catch {
    // §6.7: a Redis outage pauses auto-promotion; it must never fail a write.
  }
}

