/**
 * Split 09 §6.6 — per-channel routing and quiet hours. Both pure; the timezone math is
 * isolated in nextDeliveryTime because that is the part with the bugs.
 */
import type {
  ChannelDecision,
  NotificationChannel,
  NotificationKind,
  NotificationPreferences,
} from './types.ts';

type Cell = 'always' | 'if_enabled' | 'forced' | 'no';

/** §6.6's table, verbatim. in_app is always first and can never be disabled. */
const ROUTING: Readonly<Record<NotificationKind, Readonly<Record<NotificationChannel, Cell>>>> = {
  transfer_received: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'no' },
  refund_received: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'no' },
  transfer_sent: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'no' },
  payment_completed: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'no' },
  topup_completed: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'if_enabled' },
  withdrawal_completed: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'if_enabled' },
  topup_failed: { in_app: 'always', push: 'if_enabled', sms: 'if_enabled', email: 'if_enabled' },
  withdrawal_failed: { in_app: 'always', push: 'if_enabled', sms: 'if_enabled', email: 'if_enabled' },
  request_received: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'no' },
  request_accepted: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'no' },
  request_declined: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'no' },
  reversal_posted: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'if_enabled' },
  dispute_opened: { in_app: 'always', push: 'forced', sms: 'no', email: 'forced' },
  dispute_resolved: { in_app: 'always', push: 'forced', sms: 'no', email: 'forced' },
  account_frozen: { in_app: 'always', push: 'forced', sms: 'forced', email: 'forced' },
  statement_ready: { in_app: 'always', push: 'no', sms: 'no', email: 'if_enabled' },
  // Split 14 (plan D9): a card decision is something the holder is standing at a till for.
  card_authorized: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'no' },
  card_declined: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'no' },
  // Split 16 (plan D18): the network's two answers on a cardholder's dispute.
  card_chargeback_credited: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'if_enabled' },
  card_chargeback_represented: { in_app: 'always', push: 'if_enabled', sms: 'no', email: 'if_enabled' },
};

function enabled(channel: NotificationChannel, prefs: NotificationPreferences): boolean {
  if (channel === 'push') return prefs.pushEnabled;
  if (channel === 'sms') return prefs.smsEnabled;
  if (channel === 'email') return prefs.emailEnabled;
  return true;
}

/**
 * §6.6 quiet hours: local-time window [start, end), wrapping midnight when start > end.
 * Returns `now` when outside the window, else the next local `end` boundary. DST-safe by
 * verification: the candidate is stepped ±1 h until its LOCAL hour equals `end`.
 */
export function nextDeliveryTime(prefs: NotificationPreferences, now: Date): Date {
  const start = prefs.quietHoursStart;
  const end = prefs.quietHoursEnd;
  if (start === null || end === null || start === end) return now;

  const localHour = (d: Date): number =>
    Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: prefs.timezone,
        hour: 'numeric',
        hourCycle: 'h23',
      }).format(d),
    );

  const h = localHour(now);
  const inWindow = start < end ? h >= start && h < end : h >= start || h < end;
  if (!inWindow) return now;

  const hoursUntilEnd = (end - h + 24) % 24 || 24;
  let candidate = new Date(now);
  candidate.setUTCMinutes(0, 0, 0);
  candidate = new Date(candidate.getTime() + hoursUntilEnd * 3_600_000);
  // A DST transition inside the window shifts the local hour by ±1; correct by stepping.
  for (let i = 0; i < 3 && localHour(candidate) !== end; i += 1) {
    candidate = new Date(
      candidate.getTime() + (((end - localHour(candidate) + 24) % 24) <= 12 ? 3_600_000 : -3_600_000),
    );
  }
  return candidate;
}

/**
 * §4.2's pure router, §6.6 semantics: every channel the kind CAN reach gets a decision —
 * deliver or a stored suppression. in_app always delivers immediately (no sound, no quiet
 * hours). Urgent kinds ignore preferences and quiet hours entirely.
 */
export function routeNotification(
  kind: NotificationKind,
  urgency: 'normal' | 'urgent',
  prefs: NotificationPreferences,
  now: Date,
): readonly ChannelDecision[] {
  const row = ROUTING[kind];
  const decisions: ChannelDecision[] = [];
  for (const channel of ['in_app', 'push', 'sms', 'email'] as const) {
    const cell = row[channel];
    if (cell === 'no') continue;
    if (channel === 'in_app') {
      decisions.push({ channel, decision: 'deliver', deliverAfter: now });
      continue;
    }
    if (cell === 'forced' || urgency === 'urgent') {
      decisions.push({ channel, decision: 'deliver', deliverAfter: now });
      continue;
    }
    if (!enabled(channel, prefs)) {
      decisions.push({ channel, decision: 'suppress', deliverAfter: now, suppressReason: 'channel_disabled' });
      continue;
    }
    decisions.push({ channel, decision: 'deliver', deliverAfter: nextDeliveryTime(prefs, now) });
  }
  return decisions;
}
