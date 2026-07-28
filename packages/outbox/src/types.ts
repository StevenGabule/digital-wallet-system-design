/**
 * The envelope every consumer in the system receives.
 *
 * `eventSeq` (§12.6) is **insertion-ordered with gaps, and NOT monotonic in delivery
 * order**: a long transaction's rows publish after later-committed rows, and delivery order
 * is not guaranteed at all. It is valid as a *per-aggregate version* only because the
 * producing transaction holds the aggregate's row lock across `enqueueEvent` — a producer
 * that does not hold that lock cannot claim per-aggregate ordering. A downstream split
 * reading it as delivery-monotonic is a named risk.
 *
 * `occurredAt` is `created_at`, which is transaction START time
 * (`now()` = `transaction_timestamp()`), not commit time.
 */
export interface DomainEvent {
  readonly eventId: string;
  readonly type: string;
  readonly aggregateId: string;
  readonly payload: unknown;
  readonly correlationId: string;
  readonly occurredAt: string;
  readonly eventSeq: number;
}

export interface EventPublisher {
  /** Returns the eventIds actually accepted. */
  publish(events: readonly DomainEvent[]): Promise<readonly string[]>;
}
