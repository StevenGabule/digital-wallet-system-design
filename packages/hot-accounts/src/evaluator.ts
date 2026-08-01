/**
 * §6.5 — automatic designation, kept cheap and kept from becoming the autoscaler it must not
 * be: auto-demotion touches only `reason='auto_contention'`, every automatic transition
 * respects the flap cooldown, and the cap is enforced inside `promote` itself.
 * Leader-free: `promote` serializes on the designation row, so N replicas converge.
 */
import { getConfig } from '@app/config';
import { log } from '@app/core';
import { hotRedis } from './redis-client.ts';
import { query, withTransaction } from '@app/db';
import { beginDemotion, promote } from './designation.ts';
import { sendUnsentForGroup } from './post-routed.ts';

/** Reads `hot:contention:<acc>:<epochMinute>` counters; promotes on sustained contention. */
export async function evaluateContention(): Promise<string[]> {
  const { promoteRetriesPerMin, promoteSustainMin, flapCooldownMin } = getConfig().hot;
  const promoted: string[] = [];
  let counts: Map<string, Map<number, number>>;
  try {
    counts = await readContentionCounters();
  } catch (err) {
    // Redis down pauses auto-promotion and nothing else (§6.7).
    log.warn({ err }, 'contention counters unavailable; auto-promotion paused');
    return promoted;
  }

  const nowMinute = Math.floor(Date.now() / 60_000);
  for (const [accountId, byMinute] of counts) {
    const sustained = Array.from({ length: promoteSustainMin }, (_, i) => nowMinute - i).every(
      (minute) => (byMinute.get(minute) ?? 0) >= promoteRetriesPerMin,
    );
    if (!sustained) continue;

    const eligible = await autoTransitionAllowed(accountId, flapCooldownMin);
    if (!eligible) continue;
    try {
      await withTransaction(
        (tx) => promote(tx, { accountId, reason: 'auto_contention' }),
        { isolation: 'serializable' },
      );
      promoted.push(accountId);
      log.info({ accountId }, 'auto-promoted on sustained contention');
    } catch (err) {
      // Another replica won, or the cap is reached — both are fine outcomes here.
      log.info({ err, accountId }, 'auto-promotion skipped');
    }
  }
  return promoted;
}

/** Auto-demotes auto-promoted accounts whose queue throughput fell below the floor. */
export async function evaluateDemotions(): Promise<string[]> {
  const { demoteWritesPerMin, demoteSustainMin, flapCooldownMin } = getConfig().hot;
  const demoted: string[] = [];
  const { rows } = await query<{ account_id: string; recent: string }>(
    `SELECT h.account_id,
            (SELECT count(*) FROM hot_writes w
              WHERE w.message_group_id = h.account_id
                AND w.created_at > now() - make_interval(mins => $1))::text AS recent
       FROM hot_accounts h
      WHERE h.state = 'hot' AND h.reason = 'auto_contention'
        AND h.last_transition_at < now() - make_interval(mins => $2)`,
    [demoteSustainMin, flapCooldownMin],
  );
  for (const row of rows) {
    if (Number(row.recent) >= demoteWritesPerMin * demoteSustainMin) continue;
    try {
      await withTransaction(
        (tx) => beginDemotion(tx, { accountId: row.account_id }),
        { isolation: 'serializable' },
      );
      await sendUnsentForGroup(row.account_id); // the drain marker, after commit
      demoted.push(row.account_id);
      log.info({ accountId: row.account_id }, 'auto-demotion started: throughput below floor');
    } catch (err) {
      log.info({ err, accountId: row.account_id }, 'auto-demotion skipped');
    }
  }
  return demoted;
}

/** The flap cooldown applies to AUTOMATIC transitions only; an operator can always act. */
async function autoTransitionAllowed(accountId: string, cooldownMin: number): Promise<boolean> {
  const { rows } = await query<{ recent: boolean; state: string }>(
    `SELECT last_transition_at > now() - make_interval(mins => $2) AS recent, state::text AS state
       FROM hot_accounts WHERE account_id = $1`,
    [accountId, cooldownMin],
  );
  const row = rows[0];
  if (row === undefined) return true; // never designated: nothing to flap against
  return row.state === 'cold' && !row.recent;
}

async function readContentionCounters(): Promise<Map<string, Map<number, number>>> {
  const r = await hotRedis();
  const counts = new Map<string, Map<number, number>>();
  for await (const keys of r.scanIterator({ MATCH: 'hot:contention:*', COUNT: 500 })) {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      const parts = key.split(':'); // hot:contention:<accountId>:<epochMinute>
      const accountId = parts[2];
      const minute = Number(parts[3]);
      if (accountId === undefined || !Number.isFinite(minute)) continue;
      const raw = await r.get(key);
      if (raw === null) continue;
      const byMinute = counts.get(accountId) ?? new Map<number, number>();
      byMinute.set(minute, Number(raw));
      counts.set(accountId, byMinute);
    }
  }
  return counts;
}
