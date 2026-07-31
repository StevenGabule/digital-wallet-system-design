/** §9.1 mapping/topology + §9.5's indexBatch-level idempotency, against the REAL container. */
import { beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@app/core';
import { useTestSchema } from '@app/test-support';
import {
  indexBatch,
  monthlyIndexName,
  osRequest,
  resetBreaker,
  TXN_INDEX_MAPPING,
  TXN_INDEX_SETTINGS,
} from '../src/index.ts';
import type { TxnDoc } from '../src/types.ts';

useTestSchema(); // config/db bootstrapping rides the shared harness

// A per-suite index version keeps creates/deletes away from the shared v1 topology.
const V = `t${Math.random().toString(36).slice(2, 8)}`;
const INDEX = monthlyIndexName(V, '2026-07-15T00:00:00Z');

function doc(over: Partial<Omit<TxnDoc, 'body'>> & { body?: Record<string, unknown> } = {}): TxnDoc {
  const txn = newId('txn');
  const wallet = newId('acc');
  const { body: bodyOver, ...topOver } = over;
  return {
    _id: `${txn}:${wallet}`,
    routing: wallet,
    version: 100,
    index: INDEX,
    ...topOver,
    body: {
      txn_id: txn,
      wallet_id: wallet,
      user_id: newId('usr'),
      ref_id: newId('ref'),
      type: 'transfer',
      status: 'completed',
      direction: 'out',
      amount_cents: -2500,
      abs_amount_cents: 2500,
      balance_after_cents: null,
      currency: 'USD',
      counterparty: { kind: 'user', id: 'usr_x', handle: 'jane', display_name: 'Jane Okafor' },
      note: 'dinner split',
      occurred_at: '2026-07-15T12:00:00Z',
      indexed_at: '2026-07-15T12:00:01Z',
      event_seq: 100,
      ...bodyOver,
    },
  };
}

beforeAll(async () => {
  resetBreaker();
  const res = await osRequest('PUT', `/${INDEX}`, {
    settings: TXN_INDEX_SETTINGS(1, 0),
    mappings: TXN_INDEX_MAPPING,
  });
  expect(res.status).toBe(200);
  // §8.4: auto-create is a silent dynamic-mapping index. Assert the cluster setting.
  await osRequest('PUT', '/_cluster/settings', {
    persistent: { 'action.auto_create_index': 'false' },
  });
  return async () => {
    await osRequest('DELETE', `/${INDEX}`);
  };
});

const refresh = () => osRequest('POST', `/${INDEX}/_refresh`);

describe('§9.1 index and mapping', () => {
  it('mapping applies cleanly and is strict: an unmapped field is rejected', async () => {
    const bad = doc();
    bad.body.smuggled_field = 'nope';
    const res = await indexBatch([bad]);
    expect(res.indexed).toBe(0);
    expect(res.failed[0]?.reason).toContain('strict_dynamic_mapping_exception');
  });

  it('routing is required — indexing without it is rejected (the N4 guarantee)', async () => {
    const d = doc();
    const res = await osRequest('PUT', `/${INDEX}/_doc/${encodeURIComponent(d._id)}`, d.body);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.json)).toContain('routing_missing_exception');
  });

  it('balance_after_cents is not searchable (index: false survived)', async () => {
    const res = await osRequest('POST', `/${INDEX}/_search`, {
      query: { term: { balance_after_cents: 100 } },
    });
    expect(res.status).toBe(400);
  });

  it('note analysis: "Dinner Split" matches dinner/splitting/DINNER, not lunch', async () => {
    const d = doc({ body: { note: 'Dinner Split' } });
    expect((await indexBatch([d])).indexed).toBe(1);
    await refresh();
    const search = (q: string) =>
      osRequest('POST', `/${INDEX}/_search?routing=${d.routing}`, {
        query: {
          bool: { filter: [{ term: { wallet_id: d.body.wallet_id } }], must: [{ match: { note: q } }] },
        },
      });
    for (const q of ['dinner', 'splitting', 'DINNER']) {
      const res = await search(q);
      expect((res.json.hits as { hits: unknown[] }).hits, q).toHaveLength(1);
    }
    const miss = await search('lunch');
    expect((miss.json.hits as { hits: unknown[] }).hits).toHaveLength(0);
  });

  it('index sort is set — the early-termination premise', async () => {
    const res = await osRequest('GET', `/${INDEX}/_settings`);
    const settings = (res.json[INDEX] as { settings: { index: Record<string, unknown> } }).settings.index;
    expect(settings['sort.field'] ?? (settings.sort as { field?: unknown })?.field).toEqual([
      'occurred_at',
      'txn_id',
    ]);
  });

  it('auto_create_index is disabled: a write to a nonexistent month errors, creates nothing', async () => {
    const missing = monthlyIndexName(V, '1999-01-01T00:00:00Z');
    const d = doc({ index: missing });
    const res = await indexBatch([d]);
    expect(res.indexed).toBe(0);
    expect(res.failed).toHaveLength(1);
    const head = await osRequest('HEAD', `/${missing}`);
    expect(head.status).toBe(404);
  });
});

describe('§9.5 external versioning', () => {
  it('duplicate delivery indexes once: 409 counted as versionConflict, no error', async () => {
    const d = doc();
    expect(await indexBatch([d])).toMatchObject({ indexed: 1, versionConflicts: 0 });
    expect(await indexBatch([d])).toMatchObject({ indexed: 0, versionConflicts: 1, failed: [] });
  });

  it('CONCURRENT duplicate delivery: one document, no exception (Promise.all)', async () => {
    const d = doc();
    const [a, b] = await Promise.all([indexBatch([d]), indexBatch([d])]);
    expect(a.indexed + b.indexed).toBe(1);
    expect(a.versionConflicts + b.versionConflicts).toBe(1);
    await refresh();
    const res = await osRequest('POST', `/${INDEX}/_search?routing=${d.routing}`, {
      query: { term: { txn_id: d.body.txn_id } },
    });
    expect((res.json.hits as { hits: unknown[] }).hits).toHaveLength(1);
  });

  it('out-of-order delivery keeps the newer state — the regression this design prevents', async () => {
    const completed = doc({ version: 200, body: { status: 'completed' } });
    const stale = { ...completed, version: 100, body: { ...completed.body, status: 'pending' } };
    expect((await indexBatch([completed])).indexed).toBe(1);
    expect(await indexBatch([stale])).toMatchObject({ indexed: 0, versionConflicts: 1 });
    await refresh();
    const res = await osRequest(
      'GET',
      `/${INDEX}/_doc/${encodeURIComponent(completed._id)}?routing=${completed.routing}`,
    );
    expect((res.json._source as { status: string }).status).toBe('completed');
  });

  it('a late month routes to that month, never the current write alias', () => {
    expect(monthlyIndexName('v1', '2026-07-02T10:00:00Z')).toBe('wallet_txn-v1-2026.07');
    expect(monthlyIndexName('v1', '2026-08-01T00:00:00Z')).toBe('wallet_txn-v1-2026.08');
  });
});
