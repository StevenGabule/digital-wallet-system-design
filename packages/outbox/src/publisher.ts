import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { eventBridge, getConfig } from '@app/config';
import { log } from '@app/core';
import type { DomainEvent, EventPublisher } from './types.ts';

/** EventBridge's hard PutEvents limit. */
const PUT_EVENTS_MAX_ENTRIES = 10;

function chunk<T>(xs: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

/**
 * Wraps `eventBridge()` from `@app/config`, which already carries the AWS_ENDPOINT_URL-only
 * local/cloud switch — endpoints are never touched here.
 *
 * ONLY entries whose response element carries an `EventId` count as published. One rejected
 * entry delays one event, never its batch siblings.
 */
export function eventBridgePublisher(): EventPublisher {
  return {
    async publish(events) {
      const accepted: string[] = [];
      for (const batch of chunk(events, PUT_EVENTS_MAX_ENTRIES)) {
        const busName = getConfig().outbox.busName;
        // Each chunk is isolated: a throw on chunk 7 of 10 must not discard the six chunks
        // already on the bus. Losing them would be safe (at-least-once) but would redeliver
        // 60 events and burn an attempt on every one, accelerating them toward poison.
        let out;
        try {
          out = await eventBridge().send(
          new PutEventsCommand({
            Entries: batch.map((e) => ({
              Source: 'wallet',
              DetailType: e.type,
              EventBusName: busName,
              Detail: JSON.stringify({
                eventId: e.eventId,
                type: e.type,
                aggregateId: e.aggregateId,
                payload: e.payload,
                correlationId: e.correlationId,
                occurredAt: e.occurredAt,
                eventSeq: e.eventSeq,
              }),
            })),
          }),
          );
        } catch (err) {
          log.error({ err, entries: batch.length }, 'PutEvents failed for a chunk');
          continue;
        }
        const entries = out.Entries ?? [];
        batch.forEach((e, i) => {
          const entry = entries[i];
          if (entry?.EventId !== undefined) {
            accepted.push(e.eventId);
            return;
          }
          log.warn(
            {
              eventId: e.eventId,
              errorCode: entry?.ErrorCode,
              errorMessage: entry?.ErrorMessage,
            },
            'PutEvents rejected an entry',
          );
        });
      }
      return accepted;
    },
  };
}

let active: EventPublisher | undefined;

/** Test seam — designated for `@app/test-support` use only. */
export function setPublisher(p: EventPublisher): void {
  active = p;
}

export function activePublisher(): EventPublisher {
  active ??= eventBridgePublisher();
  return active;
}
