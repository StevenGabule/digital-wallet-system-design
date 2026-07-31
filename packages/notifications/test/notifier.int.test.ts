/** §9.6 — fan-out, dedupe, suppression, quiet hours, the sweeper. Real Postgres. */
import { beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { newId, runWithContext } from '@app/core';
import { useTestSchema } from '@app/test-support';
import { LogNotificationProvider } from '../src/provider.ts';
import { handleEvent, sweepDueNotifications } from '../src/notifier.ts';
import type { ConsumedEvent } from '../src/recipients.ts';
import type { NotificationMessage } from '../src/types.ts';

const db = useTestSchema();

const run = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

function transferEvent(over: Partial<ConsumedEvent> = {}): ConsumedEvent {
  return {
    eventId: randomUUID(),
    type: 'transfer.completed',
    aggregateId: 'txn_1',
    occurredAt: new Date().toISOString(),
    eventSeq: 1,
    payload: {
      transferId: newId('txn'),
      initiatorId: newId('usr'),
      counterpartyId: newId('usr'),
      amountCents: 2500,
      note: 'dinner',
    },
    ...over,
  };
}

async function rowsFor(eventId: string) {
  const { rows } = await db.pool.query<{
    user_id: string; channel: string; state: string; suppress_reason: string | null;
    deliver_after: Date; kind: string;
  }>(
    `SELECT user_id, channel, state, suppress_reason, deliver_after, kind
       FROM notifications WHERE event_id = $1 ORDER BY user_id, channel`,
    [eventId],
  );
  return rows;
}

async function setPrefs(userId: string, over: Record<string, unknown>): Promise<void> {
  await db.pool.query(
    `INSERT INTO notification_preferences
       (user_id, push_enabled, sms_enabled, email_enabled, quiet_hours_start, quiet_hours_end, timezone)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      userId,
      over.pushEnabled ?? true, over.smsEnabled ?? false, over.emailEnabled ?? true,
      over.quietHoursStart ?? null, over.quietHoursEnd ?? null, over.timezone ?? 'UTC',
    ],
  );
}

describe('§9.6 dedupe — the F10 correctness tests', () => {
  it('duplicate event delivery: exactly one send per (user, channel), one row per PK', async () => {
    const provider = new LogNotificationProvider();
    const e = transferEvent();
    await run(() => handleEvent(e, provider));
    await run(() => handleEvent(e, provider)); // the redelivery
    const perKey = new Map<string, number>();
    for (const m of provider.sent) {
      perKey.set(m.notificationId, (perKey.get(m.notificationId) ?? 0) + 1);
    }
    for (const [id, n] of perKey) expect(n, id).toBe(1);
    const rows = await rowsFor(e.eventId);
    // Two recipients × (in_app + push default-enabled) = 4 rows, once each.
    expect(rows).toHaveLength(4);
  });

  it('CONCURRENT duplicate delivery does not send twice (Promise.all, real Postgres)', async () => {
    const provider = new LogNotificationProvider();
    const e = transferEvent();
    await Promise.all([run(() => handleEvent(e, provider)), run(() => handleEvent(e, provider))]);
    const ids = provider.sent.map((m) => m.notificationId);
    expect(new Set(ids).size).toBe(ids.length); // never the same notification twice
    expect(await rowsFor(e.eventId)).toHaveLength(4);
  });

  it('one transfer notifies both parties with distinct kinds and bodies', async () => {
    const provider = new LogNotificationProvider();
    const e = transferEvent();
    await run(() => handleEvent(e, provider));
    const inApp = provider.sent.filter((m) => m.channel === 'in_app');
    expect(inApp).toHaveLength(2);
    const kinds = inApp.map((m) => m.kind).sort();
    expect(kinds).toEqual(['transfer_received', 'transfer_sent']);
    expect(new Set(inApp.map((m) => m.title)).size).toBe(2);
  });
});

describe('§9.6 preferences and suppression', () => {
  it('a disabled channel is a stored suppression — and a redelivery still sends nothing', async () => {
    const provider = new LogNotificationProvider();
    const e = transferEvent();
    const payer = e.payload.initiatorId as string;
    await setPrefs(payer, { pushEnabled: false });
    await run(() => handleEvent(e, provider));

    const rows = await rowsFor(e.eventId);
    const suppressed = rows.find((r) => r.user_id === payer && r.channel === 'push');
    expect(suppressed).toMatchObject({ state: 'suppressed', suppress_reason: 'channel_disabled' });
    expect(provider.sent.some((m) => m.userId === payer && m.channel === 'push')).toBe(false);

    // The user enables push one second later; the redelivery must NOT re-evaluate.
    await db.pool.query(`UPDATE notification_preferences SET push_enabled = true WHERE user_id = $1`, [payer]);
    await run(() => handleEvent(e, provider));
    expect(provider.sent.some((m) => m.userId === payer && m.channel === 'push')).toBe(false);
  });

  it('in_app cannot be disabled: every channel off still writes the inbox row', async () => {
    const provider = new LogNotificationProvider();
    const e = transferEvent();
    const payer = e.payload.initiatorId as string;
    await setPrefs(payer, { pushEnabled: false, smsEnabled: false, emailEnabled: false });
    await run(() => handleEvent(e, provider));
    const rows = await rowsFor(e.eventId);
    expect(rows.find((r) => r.user_id === payer && r.channel === 'in_app')?.state).toBe('sent');
  });

  it('urgent bypasses everything: account_frozen fires all four channels in quiet hours', async () => {
    const provider = new LogNotificationProvider();
    const userId = newId('usr');
    await setPrefs(userId, {
      pushEnabled: false, smsEnabled: false, emailEnabled: false,
      quietHoursStart: 0, quietHoursEnd: 23,
    });
    await run(() =>
      handleEvent(
        { eventId: randomUUID(), type: 'risk.account_frozen', aggregateId: userId, occurredAt: '', eventSeq: 1, payload: { userId } },
        provider,
      ),
    );
    const channels = provider.sent.filter((m) => m.userId === userId).map((m) => m.channel).sort();
    expect(channels).toEqual(['email', 'in_app', 'push', 'sms']);
  });
});

describe('§9.6 quiet hours and the sweeper', () => {
  it('quiet hours defer push; the sweeper sends it then and not before', async () => {
    const provider = new LogNotificationProvider();
    const e = transferEvent();
    const payer = e.payload.initiatorId as string;
    // A window RELATIVE to the current UTC hour, so the test holds at 23:xx too (a fixed
    // 0-23 window has a hole at hour 23 — found the hard way).
    const h = new Date().getUTCHours();
    await setPrefs(payer, {
      quietHoursStart: (h + 23) % 24,
      quietHoursEnd: (h + 1) % 24,
      timezone: 'UTC',
    });
    await run(() => handleEvent(e, provider));
    expect(provider.sent.some((m) => m.userId === payer && m.channel === 'push')).toBe(false);
    const rows = await rowsFor(e.eventId);
    const deferred = rows.find((r) => r.user_id === payer && r.channel === 'push');
    expect(deferred?.state).toBe('queued');
    expect(deferred?.deliver_after.getTime()).toBeGreaterThan(Date.now());

    // Not yet due → the sweeper must not send it early.
    await db.pool.query(`UPDATE notifications SET created_at = now() - interval '2 minutes' WHERE event_id = $1`, [e.eventId]);
    await run(() => sweepDueNotifications(provider));
    expect(provider.sent.some((m) => m.userId === payer && m.channel === 'push')).toBe(false);

    // The clock reaches deliver_after → exactly one send.
    await db.pool.query(
      `UPDATE notifications SET deliver_after = now() - interval '1 second' WHERE event_id = $1 AND channel = 'push' AND user_id = $2`,
      [e.eventId, payer],
    );
    await run(() => sweepDueNotifications(provider));
    expect(provider.sent.filter((m) => m.userId === payer && m.channel === 'push')).toHaveLength(1);
  });

  it('crash between insert and send is recovered exactly once', async () => {
    const provider = new LogNotificationProvider();
    const eventId = randomUUID();
    const userId = newId('usr');
    await db.pool.query(
      `INSERT INTO notifications (event_id, user_id, channel, kind, title, body, created_at)
       VALUES ($1, $2, 'push', 'transfer_received', 'You received $1.00', 'x', now() - interval '2 minutes')`,
      [eventId, userId],
    );
    const first = await run(() => sweepDueNotifications(provider));
    expect(first.sent).toBe(1);
    const again = await run(() => sweepDueNotifications(provider));
    expect(again.sent).toBe(0);
    expect(provider.sent.filter((m) => m.userId === userId)).toHaveLength(1);
  });

  it('send failures stop at five attempts, then failed — no sixth call', async () => {
    let calls = 0;
    const throwing = {
      name: 'boom',
      channels: ['push'] as const,
      send: async (_m: NotificationMessage) => {
        calls += 1;
        throw new Error('provider down');
      },
    };
    const eventId = randomUUID();
    await db.pool.query(
      `INSERT INTO notifications (event_id, user_id, channel, kind, title, body, created_at)
       VALUES ($1, $2, 'push', 'transfer_received', 't', 'b', now() - interval '2 minutes')`,
      [eventId, newId('usr')],
    );
    for (let i = 0; i < 8; i += 1) await run(() => sweepDueNotifications(throwing));
    expect(calls).toBe(5);
    const { rows } = await db.pool.query<{ state: string; attempts: number }>(
      `SELECT state, attempts FROM notifications WHERE event_id = $1`,
      [eventId],
    );
    expect(rows[0]).toMatchObject({ state: 'failed', attempts: 5 });
  });

  it('notification data carries no float and nothing card-shaped', async () => {
    const provider = new LogNotificationProvider();
    await run(() => handleEvent(transferEvent(), provider));
    for (const m of provider.sent) {
      for (const [k, v] of Object.entries(m.data)) {
        expect(typeof v).toBe('string');
        expect(/^\d+\.\d+$/.test(v), `${k}=${v}`).toBe(false); // no float-shaped value
        expect(/pan|card|cvv|cvc/i.test(k)).toBe(false);
      }
    }
  });
});
