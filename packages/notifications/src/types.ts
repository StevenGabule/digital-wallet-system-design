/** Split 09 §4.2 — the notification shapes. */

export type NotificationChannel = 'in_app' | 'push' | 'sms' | 'email';

export type NotificationKind =
  | 'transfer_received' | 'transfer_sent' | 'topup_completed' | 'topup_failed'
  | 'withdrawal_completed' | 'withdrawal_failed' | 'payment_completed'
  | 'refund_received' | 'reversal_posted' | 'request_received'
  | 'request_accepted' | 'request_declined' | 'dispute_opened'
  | 'dispute_resolved' | 'account_frozen' | 'statement_ready'
  | 'card_authorized' | 'card_declined' // split 14 (plan D9)
  | 'card_chargeback_credited' | 'card_chargeback_represented'; // split 16 (plan D18)

export interface NotificationMessage {
  /** `${eventId}:${userId}:${channel}` — stable across retries, the provider's dedupe key. */
  readonly notificationId: string;
  readonly userId: string;
  readonly channel: NotificationChannel;
  readonly kind: NotificationKind;
  readonly title: string;
  readonly body: string;
  /** String values only. Amounts are integer-cent strings. Nothing that could carry a PAN. */
  readonly data: Readonly<Record<string, string>>;
  readonly urgency: 'normal' | 'urgent';
}

export interface NotificationSendResult {
  readonly providerMessageId: string | null;
  readonly acceptedAt: string;
}

export interface NotificationProvider {
  readonly name: string;
  readonly channels: readonly NotificationChannel[];
  /** Throws on transient failure — the caller retries. Safe to call twice per id. */
  send(m: NotificationMessage): Promise<NotificationSendResult>;
}

export interface NotificationPreferences {
  readonly userId: string;
  readonly pushEnabled: boolean;
  readonly smsEnabled: boolean;
  readonly emailEnabled: boolean;
  readonly quietHoursStart: number | null;
  readonly quietHoursEnd: number | null;
  readonly timezone: string;
}

export const DEFAULT_PREFERENCES = (userId: string): NotificationPreferences => ({
  userId,
  pushEnabled: true,
  smsEnabled: false,
  emailEnabled: true,
  quietHoursStart: null,
  quietHoursEnd: null,
  timezone: 'UTC',
});

/** One recipient of one event: who is told, what kind, with what template inputs. */
export interface Recipient {
  readonly userId: string;
  readonly kind: NotificationKind;
  readonly urgency: 'normal' | 'urgent';
  readonly title: string;
  readonly body: string;
  readonly data: Readonly<Record<string, string>>;
}

/** The routing decision for one channel — §6.6: suppressions are DECISIONS, stored. */
export interface ChannelDecision {
  readonly channel: NotificationChannel;
  readonly decision: 'deliver' | 'suppress';
  readonly deliverAfter: Date;
  readonly suppressReason?: string;
}
