/**
 * §9 `demotion.test.ts` — the drain marker IS the demotion mechanism, and the automatic
 * evaluator respects the thresholds, the flap cooldown, the auto_contention restriction and
 * the cap.
 */
import { redis, resetConfigWith } from '@app/config';
import { newId } from '@app/core';
import { query, withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';
import { beginDemotion, promote } from '../src/designation.ts';
import {
  AccountAlreadyHotError,
  DemotionInProgressError,
  HotAccountLimitReachedError,
} from '../src/errors.ts';
import { consumeHotWritesOnce } from '../src/consumer.ts';
import { evaluateContention, evaluateDemotions } from '../src/evaluator.ts';
import { postRouted, sendHotWriteMessage, sendUnsentForGroup } from '../src/post-routed.ts';
import { refreshHotSnapshot, routeFor } from '../src/snapshot.ts';
import {
  balanceOf,
  cents,
  drainHotQueue,
  fundedWallet,
  promoteHot,
  resumBalance,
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

async function stateOf(accountId: string): Promise<string | undefined> {
  const { rows } = await query<{ state: string }>(
    'SELECT state::text AS state FROM hot_accounts WHERE account_id = $1',
    [accountId],
  );
  return rows[0]?.state;
}

describe('demotion (§6.5)', () => {
  it('demotion while queued drains before going direct', async () => {
    const hot = await fundedWallet(db.pool, 0);
    const payers: string[] = [];
    for (let i = 0; i < 150; i += 1) payers.push(await fundedWallet(db.pool, 10));
    await promoteHot(hot);

    // 100 queued...
    const first = await Promise.all(payers.slice(0, 100).map((p) => queuedCredit(p, hot, 10)));
    expect(first.every((r) => r.outcome === 'queued')).toBe(true);

    // ...beginDemotion, and immediately 50 more, genuinely interleaved.
    await withCtx(() =>
      withTransaction((tx) => beginDemotion(tx, { accountId: hot, actorId: newId('usr') }), {
        isolation: 'serializable',
      }),
    );
    await sendUnsentForGroup(hot);
    const late = await Promise.all(payers.slice(100).map((p) => queuedCredit(p, hot, 10)));

    // The 50 late ones were QUEUED, not direct: draining still routes (§6.5's table).
    expect(late.every((r) => r.outcome === 'queued')).toBe(true);
    const { rows: hw } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM hot_writes WHERE message_group_id = $1
        AND (posting->>'kind') <> 'drain_marker'`,
      [hot],
    );
    expect(Number(hw[0]?.n)).toBe(150);

    await drainHotQueue();

    expect(await stateOf(hot)).toBe('cold');
    expect(await balanceOf(hot)).toBe(BigInt(150 * 10));
    expect(await resumBalance(hot)).toBe(BigInt(150 * 10));

    // §9's acceptance criterion: entry order matches accept order. Concurrent accepts
    // inside one Promise.all wave have no defined order between them, so the assertable
    // form is the cross-wave one — every first-wave send completed before any late-wave
    // send began, and FIFO must keep the waves apart: no late posting may commit ahead of
    // an earlier queued one (§6.5's whole point).
    const firstRefs = new Set(first.map((r) => (r.outcome === 'queued' ? r.refId : '')));
    const { rows: entryOrder } = await query<{ ref_id: string }>(
      `SELECT ref_id FROM ledger_entries WHERE account_id = $1 ORDER BY created_at, id`,
      [hot],
    );
    expect(entryOrder).toHaveLength(150);
    const waveFlags = entryOrder.map((r) => firstRefs.has(r.ref_id));
    expect(waveFlags.lastIndexOf(true)).toBeLessThan(waveFlags.indexOf(false));

    // The marker never completes before the last pre-demotion write (the consumer's DB
    // fence, not broker order), and the 50 accepted DURING draining were queued, not direct.
    const { rows: marker } = await query<{ resolved_at: Date }>(
      `SELECT resolved_at FROM hot_writes WHERE message_group_id = $1
        AND (posting->>'kind') = 'drain_marker'`,
      [hot],
    );
    const { rows: preDemotion } = await query<{ m: Date }>(
      `SELECT max(resolved_at) AS m FROM hot_writes WHERE message_group_id = $1
        AND (posting->>'kind') <> 'drain_marker' AND ref_id = ANY($2)`,
      [hot, first.map((r) => (r.outcome === 'queued' ? r.refId : ''))],
    );
    expect(marker[0]!.resolved_at.getTime()).toBeGreaterThanOrEqual(preDemotion[0]!.m.getTime());

    // hot_account.demoted was emitted from the drain-marker transaction, exactly once.
    const { rows: demoted } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM outbox_events WHERE type = 'hot_account.demoted' AND aggregate_id = $1`,
      [hot],
    );
    expect(Number(demoted[0]?.n)).toBe(1);
  }, 120_000);

  it('the drain marker is the last message in its group', async () => {
    const hot = await fundedWallet(db.pool, 0);
    const payers: string[] = [];
    // Sequential on purpose: parallel fundings all debit the one clearing account.
    for (let i = 0; i < 20; i += 1) payers.push(await fundedWallet(db.pool, 5));
    await promoteHot(hot);
    await Promise.all(payers.map((p) => queuedCredit(p, hot, 5)));
    await withCtx(() =>
      withTransaction((tx) => beginDemotion(tx, { accountId: hot }), { isolation: 'serializable' }),
    );
    await sendUnsentForGroup(hot);
    await drainHotQueue();

    const { rows: marker } = await query<{ resolved_at: Date }>(
      `SELECT resolved_at FROM hot_writes WHERE message_group_id = $1
        AND (posting->>'kind') = 'drain_marker'`,
      [hot],
    );
    const { rows: latest } = await query<{ m: Date }>(
      `SELECT max(resolved_at) AS m FROM hot_writes WHERE message_group_id = $1
        AND (posting->>'kind') <> 'drain_marker'`,
      [hot],
    );
    expect(marker[0]!.resolved_at.getTime()).toBeGreaterThanOrEqual(latest[0]!.m.getTime());
    expect(await stateOf(hot)).toBe('cold');
  }, 60_000);

  it('a write accepted after demotion completes goes direct — 200-shaped, no hot_writes row', async () => {
    const acc = await fundedWallet(db.pool, 0);
    const payer = await fundedWallet(db.pool, 50);
    await promoteHot(acc);
    await withCtx(() =>
      withTransaction((tx) => beginDemotion(tx, { accountId: acc }), { isolation: 'serializable' }),
    );
    await sendUnsentForGroup(acc);
    await drainHotQueue();
    expect(await stateOf(acc)).toBe('cold');
    await refreshHotSnapshot();
    expect(routeFor([acc, payer])).toBeNull();

    const result = await queuedCredit(payer, acc, 50);
    expect(result.outcome).toBe('posted');
    const { rows } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM hot_writes WHERE message_group_id = $1
        AND (posting->>'kind') <> 'drain_marker'`,
      [acc],
    );
    expect(Number(rows[0]?.n)).toBe(0);
  }, 60_000);

  it('promotion during draining is 409 demotion_in_progress', async () => {
    const acc = await fundedWallet(db.pool, 0);
    await promoteHot(acc);
    await withCtx(() =>
      withTransaction((tx) => beginDemotion(tx, { accountId: acc }), { isolation: 'serializable' }),
    );
    await expect(
      withCtx(() =>
        withTransaction((tx) => promote(tx, { accountId: acc, reason: 'manual' }), {
          isolation: 'serializable',
        }),
      ),
    ).rejects.toBeInstanceOf(DemotionInProgressError);
  });

  it('auto-promotion fires on sustained contention with reason=auto_contention', async () => {
    const acc = await fundedWallet(db.pool, 0);
    const r = redis();
    if (!r.isOpen) await r.connect();
    const minute = Math.floor(Date.now() / 60_000);
    for (const m of [minute, minute - 1]) {
      await r.set(`hot:contention:${acc}:${m}`, '25', { EX: 180 });
    }

    const promoted = await withCtx(() => evaluateContention());
    expect(promoted).toContain(acc);
    const { rows } = await query<{ state: string; reason: string }>(
      `SELECT state::text AS state, reason::text AS reason FROM hot_accounts WHERE account_id = $1`,
      [acc],
    );
    expect(rows[0]).toEqual({ state: 'hot', reason: 'auto_contention' });
  });

  it('below-threshold or unsustained contention does not promote', async () => {
    const acc = await fundedWallet(db.pool, 0);
    const r = redis();
    if (!r.isOpen) await r.connect();
    const minute = Math.floor(Date.now() / 60_000);
    // Current minute over threshold, previous under: not sustained.
    await r.set(`hot:contention:${acc}:${minute}`, '25', { EX: 180 });
    await r.set(`hot:contention:${acc}:${minute - 1}`, '3', { EX: 180 });
    expect(await withCtx(() => evaluateContention())).not.toContain(acc);
    expect(await stateOf(acc)).toBeUndefined();
  });

  it('auto-demotion begins draining an idle auto-promoted account, and never touches a manual one', async () => {
    const auto = await fundedWallet(db.pool, 0);
    const manual = await fundedWallet(db.pool, 0);
    await promoteHot(auto, 'auto_contention');
    await promoteHot(manual, 'manual');
    // Past the flap cooldown, with zero queue throughput.
    await query(
      `UPDATE hot_accounts SET last_transition_at = now() - interval '3 hours'
        WHERE account_id = ANY($1)`,
      [[auto, manual]],
    );

    const demoted = await withCtx(() => evaluateDemotions());
    expect(demoted).toEqual([auto]);
    expect(await stateOf(auto)).toBe('draining');
    // An operator's designation is removed by an operator (§6.5).
    expect(await stateOf(manual)).toBe('hot');
    await drainHotQueue();
    expect(await stateOf(auto)).toBe('cold');
  }, 60_000);

  it('two automatic transitions inside HOT_FLAP_COOLDOWN_MIN are refused', async () => {
    const acc = await fundedWallet(db.pool, 0);
    // Freshly demoted: last_transition_at is now.
    await query(
      `INSERT INTO hot_accounts (account_id, state, reason, demoted_at, last_transition_at)
       VALUES ($1, 'cold', 'auto_contention', now(), now())`,
      [acc],
    );
    const r = redis();
    if (!r.isOpen) await r.connect();
    const minute = Math.floor(Date.now() / 60_000);
    for (const m of [minute, minute - 1]) {
      await r.set(`hot:contention:${acc}:${m}`, '99', { EX: 180 });
    }
    expect(await withCtx(() => evaluateContention())).not.toContain(acc);
    expect(await stateOf(acc)).toBe('cold');
  });

  it('the promotion past HOT_MAX_ACCOUNTS is 422 hot_account_limit_reached', async () => {
    await resetConfigWith({ HOT_MAX_ACCOUNTS: '3' });
    try {
      const accounts = await Promise.all(
        Array.from({ length: 4 }, () => fundedWallet(db.pool, 0)),
      );
      for (const acc of accounts.slice(0, 3)) await promoteHot(acc);
      await expect(promoteHot(accounts[3] as string)).rejects.toBeInstanceOf(
        HotAccountLimitReachedError,
      );
    } finally {
      await resetConfigWith({ HOT_MAX_ACCOUNTS: undefined });
    }
  });

  it('promoting an already-hot account is 409 account_already_hot', async () => {
    const acc = await fundedWallet(db.pool, 0);
    await promoteHot(acc);
    await expect(promoteHot(acc)).rejects.toBeInstanceOf(AccountAlreadyHotError);
  });
});

describe('the demotion fence (§6.3 applied to §6.5)', () => {
  it('an early drain marker is re-queued behind its stragglers — the DB, not the broker, is the fence', async () => {
    const hot = await fundedWallet(db.pool, 0);
    const payer = await fundedWallet(db.pool, 5);
    await promoteHot(hot);

    // A pre-marker command whose SendMessage crashed: a committed row with no message
    // anywhere. The broker will therefore deliver the marker FIRST — the §8 #8 crash and a
    // broker reorder look identical from the consumer's seat.
    const stragglerRef = newId('ref');
    await query(
      `INSERT INTO hot_writes (id, ref_id, message_group_id, account_ids, posting, principal_id,
                               correlation_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() - interval '10 seconds')`,
      [
        newId('hw'),
        stragglerRef,
        hot,
        [payer, hot],
        JSON.stringify({
          kind: 'generic',
          legs: [
            { accountId: payer, direction: 'debit', amountCents: 5 },
            { accountId: hot, direction: 'credit', amountCents: 5 },
          ],
          header: null,
          events: [],
        }),
        newId('usr'),
        newId('req'),
      ],
    );

    await withCtx(() =>
      withTransaction((tx) => beginDemotion(tx, { accountId: hot }), { isolation: 'serializable' }),
    );
    // Send ONLY the marker (its row is the one beginDemotion just created and left unsent
    // alongside the straggler; picking it by ref keeps the straggler stranded).
    const { rows: markerRow } = await query<{
      id: string;
      ref_id: string;
      message_group_id: string;
      correlation_id: string;
    }>(
      `SELECT id, ref_id, message_group_id, correlation_id FROM hot_writes
        WHERE message_group_id = $1 AND (posting->>'kind') = 'drain_marker'`,
      [hot],
    );
    await sendHotWriteMessage(markerRow[0]!);

    // The marker arrives, finds the straggler still queued, and refuses to complete.
    const round = await consumeHotWritesOnce({ waitSeconds: 1 });
    expect(round.demoted).toBe(0);
    expect(await stateOf(hot)).toBe('draining');

    // The requeue path front-ran the sweeper: the straggler is now IN the queue, ahead of
    // the marker's copy.
    const { rows: sent } = await query<{ enqueued_at: Date | null }>(
      `SELECT enqueued_at FROM hot_writes WHERE ref_id = $1`,
      [stragglerRef],
    );
    expect(sent[0]?.enqueued_at).not.toBeNull();
    await drainHotQueue();

    expect(await stateOf(hot)).toBe('cold');
    const { rows: order } = await query<{ kind: string; resolved_at: Date }>(
      `SELECT (posting->>'kind') AS kind, resolved_at FROM hot_writes
        WHERE message_group_id = $1 ORDER BY resolved_at`,
      [hot],
    );
    expect(order.map((r) => r.kind)).toEqual(['generic', 'drain_marker']);
    expect(await balanceOf(hot)).toBe(5n);
  }, 60_000);
});
