/**
 * Split 09 §6.6 — the fan-out. The primary key (event_id, user_id, channel) with
 * `ON CONFLICT DO NOTHING … RETURNING` IS the dedupe: exactly one delivery wins the insert
 * and is the only one that calls provider.send. Suppressions are stored rows so a
 * redelivery collides with the DECISION, not just the send.
 */
import {
  DeleteMessageCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
} from '@aws-sdk/client-sqs';
import { getConfig, sqs } from '@app/config';
import { log } from '@app/core';
import { query, withTransaction } from '@app/db';
import { recipientsFor, type ConsumedEvent } from './recipients.ts';
import { routeNotification } from './routing.ts';
import { DEFAULT_PREFERENCES, type NotificationPreferences, type NotificationProvider } from './types.ts';

export const NOTIFY_QUEUE = (): string => `read-side-notify${getConfig().readSide.queueSuffix}`;
const MAX_ATTEMPTS = 5;

export async function loadPreferences(userId: string): Promise<NotificationPreferences> {
  const { rows } = await query<{
    user_id: string; push_enabled: boolean; sms_enabled: boolean; email_enabled: boolean;
    quiet_hours_start: number | null; quiet_hours_end: number | null; timezone: string;
  }>(`SELECT * FROM notification_preferences WHERE user_id = $1`, [userId]);
  const row = rows[0];
  if (row === undefined) return DEFAULT_PREFERENCES(userId);
  return {
    userId,
    pushEnabled: row.push_enabled,
    smsEnabled: row.sms_enabled,
    emailEnabled: row.email_enabled,
    quietHoursStart: row.quiet_hours_start,
    quietHoursEnd: row.quiet_hours_end,
    timezone: row.timezone,
  };
}

interface ClaimedRow {
  event_id: string;
  user_id: string;
  channel: string;
  kind: string;
  urgency: 'normal' | 'urgent';
  title: string;
  body: string;
  data: Record<string, string>;
  deliver_after: Date;
  state: string;
}

async function send(provider: NotificationProvider, row: ClaimedRow): Promise<void> {
  try {
    const result = await provider.send({
      notificationId: `${row.event_id}:${row.user_id}:${row.channel}`,
      userId: row.user_id,
      channel: row.channel as 'in_app' | 'push' | 'sms' | 'email',
      kind: row.kind as never,
      title: row.title,
      body: row.body,
      data: row.data,
      urgency: row.urgency,
    });
    await query(
      `UPDATE notifications SET state = 'sent', sent_at = now(), provider_message_id = $4,
              attempts = attempts + 1
        WHERE event_id = $1 AND user_id = $2 AND channel = $3 AND state = 'queued'`,
      [row.event_id, row.user_id, row.channel, result.providerMessageId],
    );
  } catch (e) {
    // Row stays queued; the sweeper retries; five strikes → failed + alarm (§8.4).
    const { rows } = await query<{ attempts: number }>(
      `UPDATE notifications SET attempts = attempts + 1,
              state = CASE WHEN attempts + 1 >= $4 THEN 'failed' ELSE state END
        WHERE event_id = $1 AND user_id = $2 AND channel = $3 AND state = 'queued'
        RETURNING attempts`,
      [row.event_id, row.user_id, row.channel, MAX_ATTEMPTS],
    );
    log.warn(
      { err: e, channel: row.channel, attempts: rows[0]?.attempts },
      'notification send failed',
    );
  }
}

/** Consumer entry point. Idempotent on eventId by the PK claim. */
export async function handleEvent(e: ConsumedEvent, provider: NotificationProvider): Promise<void> {
  const recipients = recipientsFor(e);
  if (recipients.length === 0) return;
  const now = new Date();

  for (const r of recipients) {
    const prefs = await loadPreferences(r.userId);
    const decisions = routeNotification(r.kind, r.urgency, prefs, now);

    // One INSERT per channel decision inside ONE tx — the claim. Only rows RETURNING
    // actually inserted here are this delivery's to act on.
    const won = await withTransaction(async (tx) => {
      const claimed: ClaimedRow[] = [];
      for (const d of decisions) {
        const { rows } = await tx.query<ClaimedRow>(
          `INSERT INTO notifications
             (event_id, user_id, channel, kind, urgency, state, title, body, data, deliver_after, suppress_reason)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (event_id, user_id, channel) DO NOTHING
           RETURNING event_id, user_id, channel, kind, urgency, title, body, data, deliver_after, state`,
          [
            e.eventId, r.userId, d.channel, r.kind, r.urgency,
            d.decision === 'suppress' ? 'suppressed' : 'queued',
            r.title, r.body, JSON.stringify(r.data), d.deliverAfter,
            d.decision === 'suppress' ? (d.suppressReason ?? 'suppressed') : null,
          ],
        );
        if (rows[0] !== undefined) claimed.push(rows[0]);
      }
      return claimed;
    });

    for (const row of won) {
      if (row.state === 'suppressed') continue;
      if (row.deliver_after.getTime() > now.getTime()) continue; // quiet hours — the sweeper's
      await send(provider, row);
    }
  }
}

/**
 * §6.6's crash-window + quiet-hours sweeper: due queued rows older than the claim guard,
 * FOR UPDATE SKIP LOCKED so two notifier processes never double-send.
 */
export async function sweepDueNotifications(
  provider: NotificationProvider,
  opts: { olderThanSeconds?: number; limit?: number } = {},
): Promise<{ sent: number }> {
  const olderThan = opts.olderThanSeconds ?? 60;
  const rows = await withTransaction(async (tx) => {
    const { rows: due } = await tx.query<ClaimedRow>(
      `SELECT event_id, user_id, channel, kind, urgency, title, body, data, deliver_after, state
         FROM notifications
        WHERE state = 'queued' AND deliver_after <= now()
          AND created_at <= now() - make_interval(secs => $1)
          AND attempts < $2
        ORDER BY deliver_after
        LIMIT $3
        FOR UPDATE SKIP LOCKED`,
      [olderThan, MAX_ATTEMPTS, opts.limit ?? 50],
    );
    return due;
  });
  for (const row of rows) await send(provider, row);
  return { sent: rows.length };
}

async function notifyQueueUrl(): Promise<string> {
  const { QueueUrl } = await sqs().send(new GetQueueUrlCommand({ QueueName: NOTIFY_QUEUE() }));
  if (QueueUrl === undefined) throw new Error(`queue ${NOTIFY_QUEUE()} does not exist`);
  return QueueUrl;
}

/** One consumer round over the notify queue; callable directly by tests. */
export async function consumeNotifierOnce(
  provider: NotificationProvider,
  opts: { waitSeconds?: number } = {},
): Promise<{ received: number; handled: number }> {
  const queueUrl = await notifyQueueUrl();
  const out = await sqs().send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: opts.waitSeconds ?? 0,
    }),
  );
  const messages = out.Messages ?? [];
  let handled = 0;
  for (const m of messages) {
    if (m.Body === undefined || m.ReceiptHandle === undefined) continue;
    let event: ConsumedEvent | null = null;
    try {
      const parsed = JSON.parse(m.Body) as { detail?: ConsumedEvent } & ConsumedEvent;
      const d = parsed.detail ?? parsed;
      if (typeof d.eventId === 'string' && typeof d.type === 'string') event = d;
    } catch {
      /* fallthrough to delete: an unparseable body can never become parseable */
    }
    if (event !== null) {
      try {
        await handleEvent(event, provider);
        handled += 1;
      } catch (e) {
        log.warn({ err: e, eventId: event.eventId }, 'notification event left for redrive');
        continue; // do NOT delete — redrive owns poison
      }
    }
    await sqs().send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: m.ReceiptHandle }));
  }
  return { received: messages.length, handled };
}
