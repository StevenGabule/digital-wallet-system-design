/**
 * §9 `queue.test.ts` — the failure modes: redelivery, poison (deterministic vs
 * indeterminate), the DLQ, the enqueue-recovery sweeper, cross-group concurrency.
 */
import { GetQueueAttributesCommand } from '@aws-sdk/client-sqs';
import { sqs } from '@app/config';
import { newId } from '@app/core';
import { query } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';
import { HOT_DLQ, hotQueueUrl } from '../src/bootstrap.ts';
import { consumeHotWritesOnce } from '../src/consumer.ts';
import { postRouted } from '../src/post-routed.ts';
import { sweepTerminalHotWrites, sweepUnsentHotWrites } from '../src/sweeper.ts';
import {
  balanceOf,
  cents,
  drainHotQueue,
  fundedWallet,
  promoteHot,
  useHotQueues,
  withCtx,
} from './helpers.ts';

const db = useTestSchema();
useHotQueues(db);

async function queuedCredit(from: string, to: string, amount: number) {
  return withCtx(() =>
    postRouted({
      refId: newId('ref'),
      legs: [
        { accountId: from, direction: 'debit', amountCents: cents(amount) },
        { accountId: to, direction: 'credit', amountCents: cents(amount) },
      ],
      header: null,
      events: [],
      principalId: newId('usr'),
    }),
  );
}

async function dlqDepth(): Promise<number> {
  const out = await sqs().send(
    new GetQueueAttributesCommand({
      QueueUrl: await hotQueueUrl(HOT_DLQ()),
      AttributeNames: ['ApproximateNumberOfMessages'],
    }),
  );
  return Number(out.Attributes?.ApproximateNumberOfMessages ?? 0);
}

describe('the FIFO queue (§6.3, §8)', () => {
  it('a redelivered message posts no second entry pair — ref_id is the fence, not SQS', async () => {
    const hot = await fundedWallet(db.pool, 0);
    const payer = await fundedWallet(db.pool, 10);
    await promoteHot(hot);
    const accepted = await queuedCredit(payer, hot, 10);
    expect(accepted.outcome).toBe('queued');

    // First delivery: posts and commits, but the delete is suppressed — the §8 #1 crash
    // window between COMMIT and DeleteMessage.
    const first = await consumeHotWritesOnce({ suppressDelete: true, visibilityTimeout: 0 });
    expect(first.posted).toBe(1);

    // Force the §8 #2 shape too: the row reads 'queued' again, so the redelivery walks all
    // the way into postEntries and must hit the ledger's own ref fence.
    await query(
      `UPDATE hot_writes SET state = 'queued', transaction_id = NULL, resolved_at = NULL`,
    );
    const second = await consumeHotWritesOnce();
    expect(second.redelivered).toBe(1);
    expect(second.posted).toBe(0);

    const { rows } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ledger_entries WHERE ref_id = $1`,
      [accepted.outcome === 'queued' ? accepted.refId : ''],
    );
    expect(Number(rows[0]?.n)).toBe(2); // exactly one entry pair
    expect(await balanceOf(hot)).toBe(10n);
    // The loser marked nothing failed; the row keeps the winner's terminal state.
    await query(`UPDATE hot_writes SET state = 'posted', resolved_at = now()`);
  }, 60_000);

  it('a deterministic failure does not block its group', async () => {
    const hot = await fundedWallet(db.pool, 0);
    const broke = await fundedWallet(db.pool, 0); // nothing to debit
    const payers: string[] = [];
    for (let i = 0; i < 10; i += 1) payers.push(await fundedWallet(db.pool, 4));
    await promoteHot(hot);

    const poison = await queuedCredit(broke, hot, 4); // insufficient_funds at posting time
    const good = [];
    for (const p of payers) good.push(await queuedCredit(p, hot, 4));
    await drainHotQueue();

    const { rows: states } = await query<{ state: string; failure_code: string | null; n: string }>(
      `SELECT state::text AS state, failure_code, count(*)::text AS n FROM hot_writes
        GROUP BY 1, 2 ORDER BY 1`,
    );
    expect(states).toEqual([
      { state: 'failed', failure_code: 'insufficient_funds', n: '1' },
      { state: 'posted', failure_code: null, n: '10' },
    ]);
    expect(await balanceOf(hot)).toBe(40n);
    expect(await dlqDepth()).toBe(0);

    // hot_write.failed reached the outbox for the poison write.
    const { rows: failedEvents } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM outbox_events WHERE type = 'hot_write.failed' AND aggregate_id = $1`,
      [poison.outcome === 'queued' ? poison.hotWriteId : ''],
    );
    expect(Number(failedEvents[0]?.n)).toBe(1);
  }, 60_000);

  it('an indeterminate failure reaches the DLQ after maxReceiveCount, and the group drains once it does', async () => {
    const hot = await fundedWallet(db.pool, 0);
    const payer = await fundedWallet(db.pool, 6);
    await promoteHot(hot);

    // A posting kind with no registered finalizer is a wiring error: indeterminate by
    // design, so a redeploy can still process it.
    await withCtx(() =>
      postRouted({
        refId: newId('ref'),
        legs: [
          { accountId: payer, direction: 'debit', amountCents: cents(6) },
          { accountId: hot, direction: 'credit', amountCents: cents(6) },
        ],
        header: null,
        events: [],
        principalId: newId('usr'),
        kind: 'kind_nobody_registered',
      }),
    );

    // maxReceiveCount = 5: the redrive fires once the receive count exceeds 5, evaluated at
    // a later receive. LocalStack rounds short visibilities up, so poll until the move.
    let dlq = 0;
    for (let i = 0; i < 20 && dlq === 0; i += 1) {
      await consumeHotWritesOnce({ visibilityTimeout: 1 });
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      dlq = await dlqDepth();
    }
    expect(dlq).toBe(1);

    // The group is unblocked once the poison is out of it: a new write drains normally.
    const after = await queuedCredit(payer, hot, 6);
    expect(after.outcome).toBe('queued');
    await drainHotQueue();
    const { rows } = await query<{ state: string; n: string }>(
      `SELECT state::text AS state, count(*)::text AS n FROM hot_writes GROUP BY 1 ORDER BY 1`,
    );
    // The poison row stays 'queued' — its command sits in the DLQ for the operator; it is
    // never silently failed and never blocks the group again.
    expect(rows).toEqual([
      { state: 'posted', n: '1' },
      { state: 'queued', n: '1' },
    ]);
    expect(await balanceOf(hot)).toBe(6n);
  }, 60_000);

  it('a crash between INSERT and SendMessage is recovered by the sweeper', async () => {
    const hot = await fundedWallet(db.pool, 0);
    const payer = await fundedWallet(db.pool, 9);
    await promoteHot(hot);

    // The crash: a committed hot_writes row with enqueued_at NULL and no message anywhere.
    const refId = newId('ref');
    await query(
      `INSERT INTO hot_writes (id, ref_id, message_group_id, account_ids, posting, principal_id,
                               correlation_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() - interval '10 seconds')`,
      [
        newId('hw'),
        refId,
        hot,
        [payer, hot],
        JSON.stringify({
          kind: 'generic',
          legs: [
            { accountId: payer, direction: 'debit', amountCents: 9 },
            { accountId: hot, direction: 'credit', amountCents: 9 },
          ],
          header: null,
          events: [],
        }),
        newId('usr'),
        newId('req'),
      ],
    );

    expect(await sweepUnsentHotWrites()).toBe(1);
    await drainHotQueue();
    expect(await balanceOf(hot)).toBe(9n);
    const { rows } = await query<{ enqueued_at: Date | null; state: string }>(
      `SELECT enqueued_at, state::text AS state FROM hot_writes WHERE ref_id = $1`,
      [refId],
    );
    expect(rows[0]?.state).toBe('posted');
    expect(rows[0]?.enqueued_at).not.toBeNull();
  }, 60_000);

  it('different groups ride one receive batch; one group never caps another', async () => {
    const h1 = await fundedWallet(db.pool, 0);
    const h2 = await fundedWallet(db.pool, 0);
    const p1 = await fundedWallet(db.pool, 3);
    const p2 = await fundedWallet(db.pool, 3);
    await promoteHot(h1);
    await promoteHot(h2);

    await Promise.all([queuedCredit(p1, h1, 3), queuedCredit(p2, h2, 3)]);
    // Up to 10 messages per receive, from DIFFERENT groups (§6.3): both arrive in one round.
    const round = await consumeHotWritesOnce({ waitSeconds: 1 });
    expect(round.received).toBe(2);
    expect(round.posted).toBe(2);
    expect(await balanceOf(h1)).toBe(3n);
    expect(await balanceOf(h2)).toBe(3n);
  }, 60_000);

  it('terminal rows past retention are swept and queued rows never are', async () => {
    const hot = await fundedWallet(db.pool, 0);
    await promoteHot(hot);
    await query(
      `INSERT INTO hot_writes (id, ref_id, message_group_id, account_ids, posting, principal_id,
                               correlation_id, state, resolved_at, created_at)
       VALUES ($1, $2, $3, $4, '{"kind":"generic","legs":[],"header":null,"events":[]}', 'usr_sweep0000000000', 'req',
               'posted', now() - interval '10 days', now() - interval '10 days'),
              ($5, $6, $3, $4, '{"kind":"generic","legs":[],"header":null,"events":[]}', 'usr_sweep0000000000', 'req',
               'queued', NULL, now() - interval '10 days')`,
      [newId('hw'), newId('ref'), hot, [hot], newId('hw'), newId('ref')],
    );
    expect(await sweepTerminalHotWrites()).toBe(1);
    const { rows } = await query<{ state: string }>(`SELECT state::text AS state FROM hot_writes`);
    expect(rows).toEqual([{ state: 'queued' }]); // the queued row survived
  });
});
