import type { DomainEvent, EventPublisher } from '@app/outbox';
import { publisherTick } from '@app/outbox';

/** Records every published event and accepts all of them. */
export function capturingPublisher(): {
  publisher: EventPublisher;
  events: DomainEvent[];
  clear(): void;
} {
  const events: DomainEvent[] = [];
  return {
    publisher: {
      publish: async (batch) => {
        events.push(...batch);
        return batch.map((e) => e.eventId);
      },
    },
    events,
    clear: () => {
      events.length = 0;
    },
  };
}

const DRAIN_MAX_TICKS = 200;

/**
 * publisherTick() until the backlog is empty; returns the number published.
 *
 * Bounded on purpose. Under a short OUTBOX_CLAIM_TIMEOUT_MS (which this split's own suites
 * set to 100 ms) plus a failing publisher, a tick slower than the timeout re-claims the same
 * rows every iteration — an unbounded loop would hang a suite instead of failing it.
 */
export async function drainOutbox(): Promise<number> {
  let published = 0;
  for (let i = 0; i < DRAIN_MAX_TICKS; i += 1) {
    const tick = await publisherTick();
    published += tick.published;
    if (tick.claimed === 0) return published;
  }
  throw new Error(`drainOutbox did not settle within ${DRAIN_MAX_TICKS} ticks`);
}

export async function waitFor(
  pred: () => boolean | Promise<boolean>,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const intervalMs = opts.intervalMs ?? 20;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await pred()) return;
    if (Date.now() >= deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
