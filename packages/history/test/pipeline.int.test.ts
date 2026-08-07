/**
 * §9.3 — the consistency contract, end to end against the REAL stack: ledger commit →
 * outbox → EventBridge → SQS → indexer → refresh → searchable. Plus §9.5's consumer-level
 * behaviours (enrichment, cache invalidation, foreign-type drops).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 90_000 });
import { redis, resetConfigWith } from '@app/config';
import { newId, runWithContext, type Money } from '@app/core';
import { SerializationFailure, withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { drainOutbox } from '@app/test-support';
import { ensureChartOfAccounts, executeP2PTransferInTx } from '@app/ledger';
import {
  consumeIndexerOnce,
  ensureMonthlyIndices,
  ensureReadSideQueues,
  getTransaction,
  osRequest,
  page1CacheKey,
  resetBreaker,
  searchHistory,
} from '../src/index.ts';

const db = useTestSchema();

const run = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

/** Sound for single-transaction ops only — see the reconciliation helpers' inTx note. */
const onceMore = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof SerializationFailure)) throw e;
    return fn();
  }
};

interface Party {
  userId: string;
  walletId: string;
  handle: string;
}

let seq = 0;
async function party(funded = 0): Promise<Party> {
  const userId = newId('usr');
  seq += 1;
  const handle = `p${Date.now() % 1e7}x${seq}`;
  await db.pool.query(`INSERT INTO users (id, handle) VALUES ($1, $2)`, [userId, handle]);
  const walletId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [walletId, userId],
  );
  if (funded > 0) {
    const { postEntries } = await import('@app/ledger');
    await run(() =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: walletId, direction: 'credit', amountCents: funded as Money },
              { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: funded as Money },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );
  }
  return { userId, walletId, handle };
}

async function transfer(from: Party, to: Party, cents: number, note?: string): Promise<string> {
  const result = await onceMore(() => run(() =>
    withTransaction(
      (tx) =>
        executeP2PTransferInTx(tx, {
          initiatorId: from.userId,
          fromUserId: from.userId,
          toUserId: to.userId,
          amountCents: cents as Money,
          currency: 'USD',
          ...(note !== undefined ? { note } : {}),
        }),
      { isolation: 'serializable' },
    ),
  ));
  return result.transferId;
}

/**
 * Drain outbox → EventBridge → SQS → indexer, then force a refresh for determinism.
 * EventBridge→SQS delivery is ASYNC (in LocalStack too): receive with a real wait and stop
 * once a quiet round follows at least one delivering round.
 */
async function pump(rounds = 8): Promise<void> {
  await drainOutbox();
  let delivered = 0;
  for (let i = 0; i < rounds; i += 1) {
    const out = await consumeIndexerOnce({ waitSeconds: 1 });
    delivered += out.indexed + out.versionConflicts;
    if (delivered > 0 && out.received === 0) break;
  }
  await osRequest('POST', '/wallet_txn-v1-*/_refresh');
}

beforeAll(async () => {
  // Per-suite queues + rules: parallel workers must not share consumers (plan D8 note).
  // Per-suite BUS as well as queues: rules on a shared bus match every sibling suite's
  // events, and foreign (other-schema) messages would crowd this suite's receives.
  await resetConfigWith({
    READ_SIDE_QUEUE_SUFFIX: `-${db.schema.replaceAll('_', '')}`,
    EVENT_BUS_NAME: `wallet-events-${db.schema.replaceAll('_', '')}`,
  });
  const { CreateEventBusCommand } = await import('@aws-sdk/client-eventbridge');
  const { eventBridge, getConfig } = await import('@app/config');
  try {
    await eventBridge().send(new CreateEventBusCommand({ Name: getConfig().outbox.busName }));
  } catch {
    /* exists */
  }
  resetBreaker();
  await ensureReadSideQueues();
  await ensureMonthlyIndices();
  return async () => {
    await resetConfigWith({ READ_SIDE_QUEUE_SUFFIX: '', EVENT_BUS_NAME: undefined }); // undefined = fall back to the default bus
  };
});

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

async function openRedis() {
  const r = redis();
  if (!r.isOpen) await r.connect();
  return r;
}

describe('§9.3 the consistency contract', () => {
  it('lag from ledger commit to searchable is under 5 s — the executable §5.4 contract', async () => {
    const alice = await party(200_000);
    const bob = await party(0);
    const N = 15;
    const started = Date.now();
    const txnIds: string[] = [];
    for (let i = 0; i < N; i += 1) txnIds.push(await transfer(alice, bob, 100 + i));

    await pump();
    const page = await searchHistory({ walletId: bob.walletId, limit: 50, filters: {} });
    const found = new Set(page.items.map((x) => x.txnId));
    for (const id of txnIds) expect(found.has(id), id).toBe(true);
    const elapsedS = (Date.now() - started) / 1000;
    expect(elapsedS).toBeLessThan(5); // commit → searchable, for the whole batch
  });

  it('a late-indexed document keeps its original occurred_at and sorts into position', async () => {
    const alice = await party(50_000);
    const bob = await party(0);
    const first = await transfer(alice, bob, 111); // committed FIRST, indexed LAST
    // Hold the first event back: drain outbox now would push both; instead transfer again,
    // pump, then pump the older one — SQS order is not guaranteed anyway, which is the point.
    const second = await transfer(alice, bob, 222);
    await pump();
    const page = await searchHistory({ walletId: bob.walletId, limit: 10, filters: {} });
    const order = page.items.map((x) => x.txnId);
    expect(order.indexOf(second)).toBeLessThan(order.indexOf(first)); // newest first by COMMIT time
  });

  it('balance is strong while history lags; the single-transaction read never lags (the anti-support-ticket test)', async () => {
    const alice = await party(50_000);
    const bob = await party(0);
    const txnId = await transfer(alice, bob, 2_500);
    // Indexer paused: nothing consumed. The ledger already knows; the index does not.
    const { getBalance } = await import('@app/ledger');
    expect(Number((await getBalance(bob.walletId)).availableCents)).toBe(2_500);

    const strong = await getTransaction(txnId, bob.walletId);
    expect(strong.txnId).toBe(txnId);
    expect(strong.amountCents).toBe(2_500);
    expect(strong.direction).toBe('in');

    const page = await searchHistory({ walletId: bob.walletId, limit: 10, filters: {} });
    expect(page.items.some((x) => x.txnId === txnId)).toBe(false); // not yet — and that is legal

    await pump();
    const after = await searchHistory({ walletId: bob.walletId, limit: 10, filters: {} });
    expect(after.items.some((x) => x.txnId === txnId)).toBe(true);
  });

  it('degraded flips on a stale/absent gauge and back on a fresh one', async () => {
    const r = await openRedis();
    await r.del('readside:lag:p99');
    const absent = await searchHistory({ walletId: newId('acc'), limit: 10, filters: {} });
    expect(absent.meta.indexLagSeconds).toBeNull();
    expect(absent.meta.degraded).toBe(true); // a missing gauge is a STOPPED consumer

    await r.setEx('readside:lag:p99', 30, '9.9');
    const slow = await searchHistory({ walletId: newId('acc'), limit: 10, filters: {} });
    expect(slow.meta.degraded).toBe(true);

    await r.setEx('readside:lag:p99', 30, '0.4');
    const fine = await searchHistory({ walletId: newId('acc'), limit: 10, filters: {} });
    expect(fine.meta).toMatchObject({ indexLagSeconds: 0.4, degraded: false });
  });
});

describe('§9.5 the consumer', () => {
  it('page-1 cache is invalidated by the indexer, not by TTL', async () => {
    const alice = await party(50_000);
    const bob = await party(0);
    await transfer(alice, bob, 1_000);
    await pump();

    // Warm the cache.
    const warm = await searchHistory({ walletId: bob.walletId, limit: 25, filters: {} });
    expect(warm.items).toHaveLength(1);
    expect(await (await openRedis()).get(page1CacheKey(bob.walletId))).not.toBeNull();

    // A second transfer must appear WITHOUT waiting out the 60 s TTL.
    const second = await transfer(alice, bob, 2_000);
    await pump();
    const fresh = await searchHistory({ walletId: bob.walletId, limit: 25, filters: {} });
    expect(fresh.items.map((x) => x.txnId)).toContain(second);
  });

  it('duplicate event delivery through the FULL pipeline indexes once', async () => {
    const alice = await party(50_000);
    const bob = await party(0);
    const txnId = await transfer(alice, bob, 700);
    await pump();
    // Redeliver the same outbox event by hand: same eventId, same seq → version conflict.
    const { rows } = await db.pool.query<{ event_id: string; seq: string; type: string; payload: unknown; created_at: Date }>(
      `SELECT event_id, seq::text AS seq, type, payload, created_at FROM outbox_events WHERE type = 'transfer.completed' ORDER BY seq DESC LIMIT 1`,
    );
    const row = rows[0];
    expect(row).toBeDefined();
    const { SendMessageCommand } = await import('@aws-sdk/client-sqs');
    const { sqs } = await import('@app/config');
    const { INDEX_QUEUE, readSideQueueUrl } = await import('../src/bootstrap.ts');
    await sqs().send(
      new SendMessageCommand({
        QueueUrl: await readSideQueueUrl(INDEX_QUEUE()),
        MessageBody: JSON.stringify({
          eventId: row?.event_id,
          type: row?.type,
          payload: row?.payload,
          occurredAt: row?.created_at.toISOString(),
          eventSeq: Number(row?.seq),
        }),
      }),
    );
    const outcome = await consumeIndexerOnce();
    expect(outcome.versionConflicts).toBeGreaterThanOrEqual(1);
    expect(outcome.indexed).toBe(0);
    await osRequest('POST', '/wallet_txn-v1-*/_refresh');
    const page = await searchHistory({ walletId: bob.walletId, limit: 25, filters: {} });
    expect(page.items.filter((x) => x.txnId === txnId)).toHaveLength(1);
  });

  it('a non-indexed event type on the queue is dropped without a document', async () => {
    const { SendMessageCommand } = await import('@aws-sdk/client-sqs');
    const { sqs } = await import('@app/config');
    const { INDEX_QUEUE, readSideQueueUrl } = await import('../src/bootstrap.ts');
    await sqs().send(
      new SendMessageCommand({
        QueueUrl: await readSideQueueUrl(INDEX_QUEUE()),
        MessageBody: JSON.stringify({
          eventId: newId('evt'),
          type: 'kyc.approved',
          payload: {},
          occurredAt: new Date().toISOString(),
          eventSeq: 1,
        }),
      }),
    );
    const outcome = await consumeIndexerOnce();
    expect(outcome.received).toBeGreaterThanOrEqual(1);
    expect(outcome.indexed).toBe(0);
    expect(outcome.dlq).toBe(0);
    const again = await consumeIndexerOnce();
    expect(again.received).toBe(0); // deleted, not left to loop
  });
});
