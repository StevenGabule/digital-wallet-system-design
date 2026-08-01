/**
 * §6.7 — the Redis balance cache. Nothing here is authoritative; any key can vanish and the
 * only consequence is a Postgres read. Writers NEVER write a balance into Redis — they only
 * invalidate (INCR + DEL after COMMIT) — so a bug anywhere in the write path can cause a
 * cache MISS, never a wrong value. Populates happen exclusively on the read path, under the
 * per-account version fence that defeats the slow-reader-repopulates-stale race (Race A).
 */
import { getConfig } from '@app/config';
import { counter, log } from '@app/core';
import { getBalance } from '@app/ledger';
import { hotRedis } from './redis-client.ts';

const hitTotal = counter('hot_cache_hit_total');
const missTotal = counter('hot_cache_miss_total');
const guardRejected = counter('hot_cache_guard_rejected_total');
const invalidateFailed = counter('hot_cache_invalidate_failed_total');
const unavailableTotal = counter('hot_cache_unavailable_total');

const balKey = (accountId: string): string => `wal:bal:${accountId}`;
const verKey = (accountId: string): string => `wal:bal:ver:${accountId}`;

/** SET only if the version key still equals what the reader sampled BEFORE its Postgres
 *  read — any commit landing in between bumped it, and the stale value never enters. */
const GUARDED_SET = `
local v = redis.call('GET', KEYS[2])
if v == false then v = '0' end
if v == ARGV[2] then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', tonumber(ARGV[3]))
  return 1
end
return 0
`;

/** INCR the fence + DEL the value, one round trip. The 1 h TTL on the version key is
 *  refreshed on every bump; its loss merely resets the fence to 0, which is safe. */
const BUMP = `
redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[2], 3600)
redis.call('DEL', KEYS[1])
return 1
`;

const client = hotRedis;

/**
 * Cache-aside wrapper over 02's `getBalance` — same return shape, same guarantee. 02's
 * function is unchanged and still reads the primary row; this calls it on a miss.
 * `hooks.beforeSet` exists for the race test, which needs a deterministic stall between the
 * version sample and the guarded SET.
 */
export async function getBalanceCached(
  accountId: string,
  hooks: { beforeSet?: () => Promise<void> } = {},
): Promise<{ availableCents: bigint; pendingCents: bigint }> {
  let sampled: string;
  let r: Awaited<ReturnType<typeof client>>;
  try {
    r = await client();
    const v = await r.get(verKey(accountId));
    if (v === null) {
      await r.set(verKey(accountId), '0', { NX: true, EX: 3600 });
      sampled = '0';
    } else {
      sampled = v;
    }
    const hit = await r.get(balKey(accountId));
    if (hit !== null) {
      const parsed = JSON.parse(hit) as { a: number; p: number; v: number };
      if (String(parsed.v) === sampled) {
        hitTotal.inc();
        return { availableCents: BigInt(parsed.a), pendingCents: BigInt(parsed.p) };
      }
    }
  } catch (err) {
    // §6.7: Redis unavailable ⇒ one Postgres read slower, no error to the client.
    unavailableTotal.inc();
    log.warn({ err, accountId }, 'balance cache unavailable; serving from Postgres');
    return getBalance(accountId);
  }

  missTotal.inc();
  const row = await getBalance(accountId); // 02's primary-row read, unchanged
  try {
    if (hooks.beforeSet !== undefined) await hooks.beforeSet();
    const payload = JSON.stringify({
      a: Number(row.availableCents),
      p: Number(row.pendingCents),
      v: Number(sampled),
    });
    const set = await r.eval(GUARDED_SET, {
      keys: [balKey(accountId), verKey(accountId)],
      arguments: [payload, sampled, String(getConfig().hot.balanceTtlMs)],
    });
    if (set === 0) guardRejected.inc();
  } catch (err) {
    unavailableTotal.inc();
    log.warn({ err, accountId }, 'balance cache populate failed; value served from Postgres');
  }
  return row;
}

/**
 * §4 — called after COMMIT, before the HTTP response, never inside a transaction. Failures
 * are counted and logged; the money has already moved, so the response is still sent with
 * the TTL as the staleness bound (§6.7's crash-window row).
 */
export async function invalidateBalances(accountIds: readonly string[]): Promise<void> {
  let r: Awaited<ReturnType<typeof client>>;
  try {
    r = await client();
  } catch (err) {
    invalidateFailed.inc(accountIds.length);
    log.warn({ err }, 'balance invalidation skipped: redis unavailable');
    return;
  }
  for (const accountId of accountIds) {
    try {
      await r.eval(BUMP, { keys: [balKey(accountId), verKey(accountId)] });
    } catch (err) {
      invalidateFailed.inc();
      log.warn({ err, accountId }, 'balance invalidation failed');
    }
  }
}
