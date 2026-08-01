/**
 * §6.4 — the enqueue-recovery sweeper (a crash between INSERT and SendMessage leaves a row
 * on idx_hw_unsent) and the §3 retention sweep (terminal rows only; `queued` rows never).
 */
import { getConfig } from '@app/config';
import { log } from '@app/core';
import { query } from '@app/db';
import { sendHotWriteMessage } from './post-routed.ts';

export async function sweepUnsentHotWrites(): Promise<number> {
  const olderThanMs = getConfig().hot.enqueueRecoveryMs;
  const { rows } = await query<{
    id: string;
    ref_id: string;
    message_group_id: string;
    correlation_id: string;
  }>(
    `SELECT id, ref_id, message_group_id, correlation_id FROM hot_writes
      WHERE state = 'queued' AND enqueued_at IS NULL
        AND created_at < now() - make_interval(secs => $1::float / 1000)
      ORDER BY created_at`,
    [olderThanMs],
  );
  let sent = 0;
  for (const row of rows) {
    try {
      // Safe to double-send: MessageDeduplicationId collapses it within 5 minutes and
      // ref_id forever.
      await sendHotWriteMessage(row);
      sent += 1;
    } catch (err) {
      log.warn({ err, hotWriteId: row.id }, 'enqueue-recovery send failed; will retry');
    }
  }
  if (sent > 0) log.info({ sent }, 'unsent hot writes recovered');
  return sent;
}

export async function sweepTerminalHotWrites(): Promise<number> {
  const days = getConfig().hot.writeRetentionDays;
  const res = await query(
    `DELETE FROM hot_writes
      WHERE resolved_at IS NOT NULL AND resolved_at < now() - make_interval(days => $1)`,
    [days],
  );
  return res.rowCount ?? 0;
}
