/**
 * Split 09 §4.2 — v1's whole delivery tier. Everything F10 can get wrong (which events,
 * fan-out, preferences, dedupe, quiet hours) happens ABOVE this interface; a vendor SDK
 * would add credentials and flakiness and nothing testable. Upgrade trigger: the first
 * real channel — then send() gains a rate limiter, bounded retry, and a 'bounced' state.
 */
import { log } from '@app/core';
import type { NotificationMessage, NotificationProvider, NotificationSendResult } from './types.ts';

export class LogNotificationProvider implements NotificationProvider {
  readonly name = 'log';
  readonly channels = ['in_app', 'push', 'sms', 'email'] as const;
  /** For tests: everything this provider was asked to send, in order. */
  readonly sent: NotificationMessage[] = [];

  async send(m: NotificationMessage): Promise<NotificationSendResult> {
    this.sent.push(m);
    // The structured line IS the delivery. Never the body of a PAN-bearing field — data
    // values are plain strings by type, and the message id is the dedupe evidence.
    log.info(
      { notificationId: m.notificationId, channel: m.channel, kind: m.kind, urgency: m.urgency },
      'notification sent',
    );
    return { providerMessageId: `log_${m.notificationId}`, acceptedAt: new Date().toISOString() };
  }
}
