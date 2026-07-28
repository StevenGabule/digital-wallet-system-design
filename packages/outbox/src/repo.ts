import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { getConfig } from '@app/config';
import { gauge, log } from '@app/core';
import { query } from '@app/db';
import { activePublisher } from './publisher.ts';
import type { DomainEvent } from './types.ts';

/** Generated once per process. */
const CLAIMER = `${hostname()}-${process.pid}`;

// Registered eagerly: lazily-registered series are absent from snapshotMetrics() in a
// healthy process, so a dashboard cannot distinguish "zero poison" from "publisher down".
gauge('outbox_lag').set(0);
gauge('outbox_poison_total').set(0);

const SWEEP_LIMIT = 1000;
const SWEEP_EVERY_TICKS = 300;
const LAG_SAMPLE_EVERY_TICKS = 10;

interface ClaimedRow {
  event_id: string;
  seq: number;
  type: string;
  aggregate_id: string;
  payload: unknown;
  correlation_id: string;
  created_at: Date;
  attempts: number;
}

function toDomainEvent(r: ClaimedRow): DomainEvent {
  return {
    eventId: r.event_id,
    type: r.type,
    aggregateId: r.aggregate_id,
    payload: r.payload,
    correlationId: r.correlation_id,
    occurredAt: r.created_at.toISOString(),
    eventSeq: r.seq,
  };
}

/**
 * One committed statement, so the claim survives a crash. `FOR UPDATE SKIP LOCKED` makes N
 * publishers safe with no coordination; the claim timeout makes a crashed publisher's rows
 * re-eligible without a reaper.
 *
 * `seq` MUST be in the RETURNING (§12.6) — it becomes `DomainEvent.eventSeq`.
 */
async function claim(): Promise<ClaimedRow[]> {
  const { maxAttempts, claimTimeoutMs, batchSize } = getConfig().outbox;
  const { rows } = await query<ClaimedRow>(
    `UPDATE outbox_events SET claimed_at = now(), claimed_by = $1, attempts = attempts + 1
      WHERE event_id IN (
        SELECT event_id FROM outbox_events
         WHERE published_at IS NULL
           AND attempts < $2
           AND (claimed_at IS NULL OR claimed_at < now() - ($3 || ' milliseconds')::interval)
         ORDER BY seq
         FOR UPDATE SKIP LOCKED
         LIMIT $4)
      RETURNING event_id, seq, type, aggregate_id, payload, correlation_id, created_at, attempts`,
    [CLAIMER, maxAttempts, String(claimTimeoutMs), batchSize],
  );
  // Claimed and published in seq order; delivery order is NOT guaranteed.
  return rows.sort((a, b) => a.seq - b.seq);
}

export async function publisherTick(): Promise<{
  claimed: number;
  published: number;
  failed: number;
}> {
  const rows = await claim();
  if (rows.length === 0) return { claimed: 0, published: 0, failed: 0 };

  const events = rows.map(toDomainEvent);
  let accepted: readonly string[] = [];
  let reason = 'the publisher did not accept this event';
  try {
    accepted = await activePublisher().publish(events);
  } catch (e) {
    // A whole-batch failure. Publish-then-mark means a crash here simply redelivers.
    reason = e instanceof Error ? e.message : String(e);
    log.error({ err: e, claimed: rows.length }, 'outbox publish failed');
  }

  // NEVER trust the publisher's return value verbatim: an id outside this batch would stamp
  // published_at on an event that was never published — silent, permanent event loss, the
  // one thing the outbox exists to prevent. setPublisher is a public seam.
  const claimedIds = new Set(rows.map((r) => r.event_id));
  const acceptedSet = new Set(accepted.filter((id) => claimedIds.has(id)));
  const failed = rows.filter((r) => !acceptedSet.has(r.event_id));

  if (acceptedSet.size > 0) {
    // `claimed_by = $2` scopes the write to the claim this tick still owns. If publish()
    // outran claimTimeoutMs another publisher has already taken these rows, and this late
    // write must not clobber its work.
    await query(
      `UPDATE outbox_events SET published_at = now(), last_error = NULL
        WHERE event_id = ANY($1) AND claimed_by = $2 AND published_at IS NULL`,
      [[...acceptedSet], CLAIMER],
    );
  }
  if (failed.length > 0) {
    await query(
      `UPDATE outbox_events SET last_error = $2
        WHERE event_id = ANY($1) AND claimed_by = $3 AND published_at IS NULL`,
      [failed.map((r) => r.event_id), reason.slice(0, 2000), CLAIMER],
    );
  }

  return { claimed: rows.length, published: acceptedSet.size, failed: failed.length };
}

/**
 * Age in ms of the OLDEST *live* unpublished event — not a per-tick count(*).
 *
 * `attempts < maxAttempts` is load-bearing: poison rows are never published and are never
 * swept, so without it the first event to reach maxAttempts pins `min(created_at)` forever
 * and outbox_lag — "the single signal that events are stuck" — climbs monotonically for the
 * life of the deployment. Poison is reported separately by `outbox_poison_total`.
 */
export async function sampleOutboxLag(): Promise<{ lagMs: number; poison: number }> {
  const { maxAttempts } = getConfig().outbox;
  const { rows } = await query<{ lag_ms: string | null; poison: string }>(
    `SELECT (EXTRACT(EPOCH FROM (now() - min(created_at) FILTER (WHERE attempts < $1))) * 1000)
              ::bigint::text AS lag_ms,
            count(*) FILTER (WHERE attempts >= $1)::text AS poison
       FROM outbox_events WHERE published_at IS NULL`,
    [maxAttempts],
  );
  const raw = rows[0]?.lag_ms;
  const lagMs = raw === null || raw === undefined ? 0 : Number(raw);
  const poison = Number(rows[0]?.poison ?? 0);
  gauge('outbox_lag').set(lagMs);
  // Derived from the DATABASE, not from in-process state: the plan's primary poison scenario
  // is a crash-looping publisher that dies after the claim commits and before any publish,
  // so an in-process counter would never fire for it.
  gauge('outbox_poison_total').set(poison);
  return { lagMs, poison };
}

export async function sweepPublished(): Promise<number> {
  const { retentionDays } = getConfig().outbox;
  const { rowCount } = await query(
    `DELETE FROM outbox_events WHERE event_id IN (
       SELECT event_id FROM outbox_events
        WHERE published_at IS NOT NULL
          AND published_at < now() - ($1 || ' days')::interval
        LIMIT $2)`,
    [String(retentionDays), SWEEP_LIMIT],
  );
  return rowCount ?? 0;
}

/**
 * `timers/promises` removes its own abort listener when the timer settles. A hand-rolled
 * `addEventListener('abort', …, { once: true })` does NOT — it is only removed if abort
 * fires — so at a 200 ms poll interval it accumulated ~432k listeners a day on the one
 * long-lived signal in the daemon.
 */
const sleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
  try {
    await delay(ms, undefined, signal !== undefined ? { signal } : {});
  } catch {
    // AbortError — the loop's own abort check handles the exit.
  }
};

/**
 * Tick, sleep, repeat. On abort the IN-FLIGHT batch finishes claim→publish→mark, then the
 * loop resolves — SIGTERM must not strand a claimed batch.
 */
export async function runPublisher(opts: { readonly signal?: AbortSignal } = {}): Promise<void> {
  const { signal } = opts;
  let ticks = 0;

  for (;;) {
    if (signal !== undefined && signal.aborted) break;
    ticks += 1;
    try {
      await publisherTick();
      if (ticks % LAG_SAMPLE_EVERY_TICKS === 0) await sampleOutboxLag();
      if (ticks % SWEEP_EVERY_TICKS === 0) await sweepPublished();
    } catch (e) {
      log.error({ err: e }, 'outbox publisher tick failed');
    }
    if (signal !== undefined && signal.aborted) break;
    await sleep(getConfig().outbox.pollIntervalMs, signal);
  }
}
