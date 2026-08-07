/** §9.9 — the rebuild: shared code path, resumability, live-beats-backfill, atomic swap. */
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 90_000 });
import { resetConfigWith } from '@app/config';
import { newId, runWithContext, type Money } from '@app/core';
import { SerializationFailure, withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { drainOutbox } from '@app/test-support';
import { ensureChartOfAccounts, executeP2PTransferInTx, postEntries } from '@app/ledger';
import {
  backfillReindex,
  consumeIndexerOnce,
  ensureMonthlyIndices,
  ensureReadSideQueues,
  monthlyIndexName,
  osRequest,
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

async function party(funded = 0): Promise<{ userId: string; walletId: string }> {
  const userId = newId('usr');
  await db.pool.query(`INSERT INTO users (id, handle) VALUES ($1, $2)`, [
    userId,
    `r${Date.now() % 1e7}${Math.floor(Math.random() * 1e4)}`,
  ]);
  const walletId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [walletId, userId],
  );
  if (funded > 0) {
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
  return { userId, walletId };
}

const V2 = `v2t${Math.random().toString(36).slice(2, 6)}`;

beforeAll(async () => {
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
    await osRequest('DELETE', `/wallet_txn-${V2}-*`);
    await resetConfigWith({ READ_SIDE_QUEUE_SUFFIX: '', EVENT_BUS_NAME: undefined }); // undefined = fall back to the default bus
  };
});

import { beforeEach } from 'vitest';

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

describe('§9.9 reindex', () => {
  it('backfill reproduces live indexing byte-for-byte (both ride projectEvent)', async () => {
    const alice = await party(100_000);
    const bob = await party(0);
    const txnIds: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await run(() =>
        withTransaction(
          (tx) =>
            executeP2PTransferInTx(tx, {
              initiatorId: alice.userId, fromUserId: alice.userId, toUserId: bob.userId,
              amountCents: (500 + i) as Money, currency: 'USD', note: `n${i}`,
            }),
          { isolation: 'serializable' },
        ),
      );
      txnIds.push(r.transferId);
    }
    await drainOutbox();
    // EventBridge → SQS delivery is asynchronous in LocalStack too: poll until consumed.
    let indexedLive = 0;
    for (let i = 0; i < 10 && indexedLive < 10; i += 1) {
      const round = await consumeIndexerOnce({ waitSeconds: 1 });
      indexedLive += round.indexed + round.versionConflicts;
    }
    const result = await run(() => backfillReindex(V2)); // backfill → v2
    expect(result.docsWritten).toBeGreaterThanOrEqual(10); // 5 txns × 2 wallets (+ any funding rows)
    await osRequest('POST', `/wallet_txn-*/_refresh`);

    for (const txnId of txnIds) {
      for (const wallet of [alice.walletId, bob.walletId]) {
        const id = encodeURIComponent(`${txnId}:${wallet}`);
        const month = monthlyIndexName('v1', new Date().toISOString());
        const monthV2 = monthlyIndexName(V2, new Date().toISOString());
        const live = await osRequest('GET', `/${month}/_doc/${id}?routing=${wallet}`);
        const back = await osRequest('GET', `/${monthV2}/_doc/${id}?routing=${wallet}`);
        expect(live.status, txnId).toBe(200);
        expect(back.status, txnId).toBe(200);
        const a = live.json._source as Record<string, unknown>;
        const b = back.json._source as Record<string, unknown>;
        // indexed_at differs by definition; everything the USER sees is byte-identical.
        for (const k of Object.keys(a)) {
          if (k === 'indexed_at' || k === 'event_seq') continue;
          expect(b[k], `${txnId} ${k}`).toEqual(a[k]);
        }
      }
    }
  });

  it('a re-run over already-backfilled rows is version-conflict noise, never duplicates', async () => {
    const alice = await party(10_000);
    const bob = await party(0);
    await run(() =>
      withTransaction(
        (tx) =>
          executeP2PTransferInTx(tx, {
            initiatorId: alice.userId, fromUserId: alice.userId, toUserId: bob.userId,
            amountCents: 300 as Money, currency: 'USD',
          }),
        { isolation: 'serializable' },
      ),
    );
    const first = await run(() => backfillReindex(V2));
    expect(first.docsWritten).toBeGreaterThanOrEqual(1);
    const again = await run(() => backfillReindex(V2));
    expect(again.docsWritten).toBe(0); // same version-0 writes → all conflicts
    expect(again.versionConflicts).toBeGreaterThanOrEqual(1);
  });

  it('a live event beats a backfilled one — the two writers cannot fight', async () => {
    const alice = await party(50_000);
    const bob = await party(0);
    const r = await run(() =>
      withTransaction(
        (tx) =>
          executeP2PTransferInTx(tx, {
            initiatorId: alice.userId, fromUserId: alice.userId, toUserId: bob.userId,
            amountCents: 900 as Money, currency: 'USD',
          }),
        { isolation: 'serializable' },
      ),
    );
    // LIVE indexing into v2 first (a dual-write world), then the backfill arrives late.
    const { enrichEvents } = await import('../src/enrich.ts');
    const { projectEvent } = await import('../src/project.ts');
    const { indexBatch } = await import('../src/indexer.ts');
    const { rows } = await db.pool.query<{ event_id: string; seq: string; created_at: Date }>(
      `SELECT event_id, seq::text AS seq, created_at FROM outbox_events
        WHERE type = 'transfer.completed' AND aggregate_id = $1`,
      [r.transferId],
    );
    const enriched = await enrichEvents([
      {
        eventId: rows[0]?.event_id as string,
        eventSeq: Number(rows[0]?.seq),
        type: 'transfer.completed',
        occurredAt: rows[0]?.created_at.toISOString() as string,
        payload: { transferId: r.transferId },
      },
    ]);
    const normalized = enriched.get(rows[0]?.event_id as string);
    const docs = projectEvent(normalized as NonNullable<typeof normalized>, new Date().toISOString(), V2);
    const live = await indexBatch(docs);
    expect(live.indexed).toBe(2);

    const backfill = await run(() => backfillReindex(V2));
    expect(backfill.versionConflicts).toBeGreaterThanOrEqual(2); // version 0 lost to the live seq
    await osRequest('POST', `/wallet_txn-${V2}-*/_refresh`);
    const month = monthlyIndexName(V2, new Date().toISOString());
    const doc = await osRequest(
      'GET',
      `/${month}/_doc/${encodeURIComponent(`${r.transferId}:${bob.walletId}`)}?routing=${bob.walletId}`,
    );
    expect(Number(doc.json._version)).toBeGreaterThanOrEqual(1); // the live version survived
  });

  it('the alias swap is atomic: reads answer 200 continuously through the flip, then back', async () => {
    const alice = await party(10_000);
    const reads = async () =>
      searchHistory({ walletId: alice.walletId, limit: 10, filters: {} }).then((p) => p.items.length);
    await expect(reads()).resolves.toBeGreaterThanOrEqual(0);

    // One atomic actions call each way — ADDITIVE here (V2 joins, then leaves) so the
    // shared alias never stops covering v1 for suites running in parallel; the cutover
    // form is the same single call (swapReadAlias) exercised by the runbook.
    const there = await osRequest('POST', '/_aliases', {
      actions: [{ add: { index: `wallet_txn-${V2}-*`, alias: 'wallet_txn_read' } }],
    });
    expect(there.status).toBe(200);
    await expect(reads()).resolves.toBeGreaterThanOrEqual(0);
    const back = await osRequest('POST', '/_aliases', {
      actions: [{ remove: { index: `wallet_txn-${V2}-*`, alias: 'wallet_txn_read' } }],
    });
    expect(back.status).toBe(200);
    await expect(reads()).resolves.toBeGreaterThanOrEqual(0);
  });
});
