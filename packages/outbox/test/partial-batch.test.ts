import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { disposeConfig, initConfig } from '@app/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DomainEvent } from '../src/index.ts';
import { eventBridgePublisher } from '../src/index.ts';

/**
 * THE ONE NAMED MOCK EXCEPTION IN THE ENTIRE SPLIT.
 *
 * LocalStack cannot emulate per-entry PutEvents failures — it answers
 * `FailedEntryCount: 0` — nor does it enforce the 10-entry limit. Both behaviours are
 * therefore unit-tested against a stubbed PutEvents *response*; everything else in this
 * section is an integration test against the real stack.
 */
const sent: PutEventsCommand[] = [];
let respond: (cmd: PutEventsCommand) => unknown = () => ({ Entries: [], FailedEntryCount: 0 });

vi.mock('@app/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@app/config')>();
  return {
    ...actual,
    eventBridge: () => ({
      send: async (cmd: PutEventsCommand) => {
        sent.push(cmd);
        return respond(cmd);
      },
    }),
  };
});

const event = (n: number): DomainEvent => ({
  eventId: `evt-${n}`,
  type: 'wallet.created',
  aggregateId: `wal_${n}`,
  payload: { n },
  correlationId: 'cor_1',
  occurredAt: '2026-07-29T00:00:00.000Z',
  eventSeq: n,
});

beforeAll(async () => {
  await initConfig({
    DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:55433/wallet',
    AUTH_JWT_SECRET: 'x'.repeat(32),
    QR_SIGNING_SECRET: 'x'.repeat(32),
    KYC_FINGERPRINT_KEY: 'x'.repeat(32),
    RAIL_WEBHOOK_SECRET: 'x'.repeat(32),
    CARD_ISSUING_WEBHOOK_SECRET: 'x'.repeat(32),
    EVENT_BUS_NAME: 'wallet-events',
  });
});

afterAll(async () => {
  await disposeConfig();
});

describe('PutEvents partial failure', () => {
  it('marks only the entries that came back with an EventId', async () => {
    sent.length = 0;
    const events = Array.from({ length: 10 }, (_, i) => event(i));
    respond = () => ({
      FailedEntryCount: 1,
      Entries: events.map((e, i) =>
        // The fourth entry is rejected: no EventId, an ErrorCode instead.
        i === 3
          ? { ErrorCode: 'ThrottlingException', ErrorMessage: 'Rate exceeded' }
          : { EventId: `aws-${e.eventId}` },
      ),
    });

    const accepted = await eventBridgePublisher().publish(events);

    expect(accepted).toHaveLength(9);
    expect(accepted).not.toContain('evt-3');
    // One rejected entry delays one event, never its batch siblings.
    expect([...accepted].sort()).toEqual(
      events.filter((e) => e.eventId !== 'evt-3').map((e) => e.eventId).sort(),
    );
  });

  it('treats a response with fewer entries than requested as a failure for the rest', async () => {
    sent.length = 0;
    const events = Array.from({ length: 3 }, (_, i) => event(i));
    respond = () => ({ FailedEntryCount: 0, Entries: [{ EventId: 'aws-0' }] });
    const accepted = await eventBridgePublisher().publish(events);
    expect(accepted).toEqual(['evt-0']);
  });

  it('treats a missing Entries array as a total failure', async () => {
    sent.length = 0;
    respond = () => ({});
    expect(await eventBridgePublisher().publish([event(0)])).toEqual([]);
  });
});

describe('PutEvents chunking', () => {
  it('chunks 25 events into batches of 10 / 10 / 5', async () => {
    sent.length = 0;
    const events = Array.from({ length: 25 }, (_, i) => event(i));
    respond = (cmd) => ({
      FailedEntryCount: 0,
      Entries: (cmd.input.Entries ?? []).map((_, i) => ({ EventId: `aws-${i}` })),
    });

    const accepted = await eventBridgePublisher().publish(events);

    expect(sent.map((c) => c.input.Entries?.length)).toEqual([10, 10, 5]);
    expect(accepted).toHaveLength(25);
  });

  it('sends the §12.6 Detail shape with the right envelope fields', async () => {
    sent.length = 0;
    respond = () => ({ FailedEntryCount: 0, Entries: [{ EventId: 'aws-0' }] });
    await eventBridgePublisher().publish([event(7)]);

    const entry = sent[0]?.input.Entries?.[0];
    expect(entry?.Source).toBe('wallet');
    expect(entry?.DetailType).toBe('wallet.created');
    expect(entry?.EventBusName).toBe('wallet-events');
    expect(JSON.parse(entry?.Detail ?? '{}')).toEqual({
      eventId: 'evt-7',
      type: 'wallet.created',
      aggregateId: 'wal_7',
      payload: { n: 7 },
      correlationId: 'cor_1',
      occurredAt: '2026-07-29T00:00:00.000Z',
      eventSeq: 7,
    });
  });

  it('sends nothing at all for an empty batch', async () => {
    sent.length = 0;
    expect(await eventBridgePublisher().publish([])).toEqual([]);
    expect(sent).toHaveLength(0);
  });
});
