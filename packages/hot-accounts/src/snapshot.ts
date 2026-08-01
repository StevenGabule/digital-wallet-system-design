/**
 * §6.2 — the in-process hot-set snapshot. Sourced from Postgres on a HOT_ROUTE_REFRESH_MS
 * timer, never queried per request and never from Redis (a Redis outage must not misroute).
 *
 * Staleness is safe in BOTH directions: cold-while-hot posts direct (contends, correct);
 * hot-while-cold queues (drains into the same postEntries, correct). Neither can produce a
 * wrong balance, because the queue was never the correctness mechanism.
 */
import { getConfig } from '@app/config';
import { log } from '@app/core';
import { query } from '@app/db';
import type { HotState } from './types.ts';

let snapshot = new Map<string, HotState>();
let snapshotAtMs = 0;

export async function refreshHotSnapshot(): Promise<void> {
  const { rows } = await query<{ account_id: string; state: HotState }>(
    `SELECT account_id, state::text AS state FROM hot_accounts WHERE state <> 'cold'`,
  );
  snapshot = new Map(rows.map((r) => [r.account_id, r.state]));
  snapshotAtMs = Date.now();
}

/** In-process snapshot read. An account the snapshot has never seen is cold. */
export function hotStateOf(accountId: string): HotState {
  return snapshot.get(accountId) ?? 'cold';
}

/** Infinity before the first refresh — "never refreshed" must not read as "fresh". */
export function snapshotAgeMs(): number {
  return snapshotAtMs === 0 ? Number.POSITIVE_INFINITY : Date.now() - snapshotAtMs;
}

/**
 * §6.2 Rule 1: any participant hot (or draining — new writes still queue while draining)
 * ⇒ the whole posting is queued. Rule 2: the MessageGroupId is the lexicographically
 * smallest hot account id — the unit of contention, tiebroken the way 02 already tiebreaks.
 */
export function routeFor(accountIds: readonly string[]): string | null {
  const hot = accountIds.filter((id) => hotStateOf(id) !== 'cold').sort();
  return hot[0] ?? null;
}

/** Composition-root loop. Returns the stopper; the first refresh is awaited by nobody —
 *  an unrefreshed snapshot routes everything direct, which is the safe direction. */
export function startHotSnapshotRefresh(): () => void {
  const tick = (): void => {
    void refreshHotSnapshot().catch((err: unknown) => {
      // Keep the last known snapshot; a read failure must not flip routing.
      log.warn({ err }, 'hot snapshot refresh failed; serving the previous snapshot');
    });
  };
  tick();
  const timer = setInterval(tick, getConfig().hot.routeRefreshMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Test seam: a suite that tears its schema down mid-run must not leak hot ids forward. */
export function resetHotSnapshotForTests(): void {
  snapshot = new Map();
  snapshotAtMs = 0;
}
