/** `@app/notifications` — split 09. Surface grows per stage; see plan.md. */
export { nextDeliveryTime, routeNotification } from './routing.ts';
export { fmtUsd, recipientsFor, type ConsumedEvent } from './recipients.ts';
export { LogNotificationProvider } from './provider.ts';
export {
  consumeNotifierOnce,
  handleEvent,
  loadPreferences,
  NOTIFY_QUEUE,
  sweepDueNotifications,
} from './notifier.ts';
export { notificationRoutes } from './routes.ts';
export {
  DEFAULT_PREFERENCES,
  type ChannelDecision,
  type NotificationChannel,
  type NotificationKind,
  type NotificationMessage,
  type NotificationPreferences,
  type NotificationProvider,
  type NotificationSendResult,
  type Recipient,
} from './types.ts';
