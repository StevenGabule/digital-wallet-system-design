/** §9.6's pure half — routing table, quiet hours (timezones, midnight wrap), templates. */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PREFERENCES, fmtUsd, nextDeliveryTime, recipientsFor, routeNotification } from '../src/index.ts';
import type { NotificationPreferences } from '../src/types.ts';

const prefs = (over: Partial<NotificationPreferences> = {}): NotificationPreferences => ({
  ...DEFAULT_PREFERENCES('usr_x'),
  ...over,
});

const NOON = new Date('2026-07-12T12:00:00Z');

describe('routeNotification', () => {
  it('in_app always delivers, immediately, and cannot be disabled', () => {
    const out = routeNotification(
      'transfer_received',
      'normal',
      prefs({ pushEnabled: false, smsEnabled: false, emailEnabled: false }),
      NOON,
    );
    const inApp = out.find((d) => d.channel === 'in_app');
    expect(inApp).toMatchObject({ decision: 'deliver' });
    expect(inApp?.deliverAfter).toEqual(NOON);
  });

  it('a disabled channel is a stored SUPPRESSION, not an omission', () => {
    const out = routeNotification('transfer_received', 'normal', prefs({ pushEnabled: false }), NOON);
    expect(out.find((d) => d.channel === 'push')).toMatchObject({
      decision: 'suppress',
      suppressReason: 'channel_disabled',
    });
  });

  it('channels the kind never reaches produce no decision at all', () => {
    const out = routeNotification('transfer_received', 'normal', prefs({ smsEnabled: true }), NOON);
    expect(out.some((d) => d.channel === 'sms')).toBe(false);
    expect(out.some((d) => d.channel === 'email')).toBe(false);
  });

  it('urgent bypasses everything: account_frozen fires all four channels immediately in quiet hours', () => {
    const out = routeNotification(
      'account_frozen',
      'urgent',
      prefs({
        pushEnabled: false,
        smsEnabled: false,
        emailEnabled: false,
        quietHoursStart: 0,
        quietHoursEnd: 23,
      }),
      NOON,
    );
    expect(out.map((d) => d.channel).sort()).toEqual(['email', 'in_app', 'push', 'sms']);
    expect(out.every((d) => d.decision === 'deliver' && d.deliverAfter.getTime() === NOON.getTime())).toBe(true);
  });

  it('statement_ready reaches email if enabled and never push/sms', () => {
    const out = routeNotification('statement_ready', 'normal', prefs(), NOON);
    expect(out.map((d) => d.channel).sort()).toEqual(['email', 'in_app']);
  });

  it('quiet hours defer push but never in_app', () => {
    const p = prefs({ quietHoursStart: 22, quietHoursEnd: 7, timezone: 'UTC' });
    const night = new Date('2026-07-12T23:00:00Z');
    const out = routeNotification('transfer_received', 'normal', p, night);
    expect(out.find((d) => d.channel === 'in_app')?.deliverAfter).toEqual(night);
    const push = out.find((d) => d.channel === 'push');
    expect(push?.deliverAfter.toISOString()).toBe('2026-07-13T07:00:00.000Z');
  });
});

describe('nextDeliveryTime (§6.6 — the part with the timezone bugs)', () => {
  const quiet = (tz: string): NotificationPreferences =>
    prefs({ quietHoursStart: 22, quietHoursEnd: 7, timezone: tz });

  it('outside the window returns now unchanged', () => {
    expect(nextDeliveryTime(quiet('UTC'), NOON)).toEqual(NOON);
  });

  it('23:00 local inside 22–07 defers to the next local 07:00', () => {
    const at = new Date('2026-07-12T23:30:00Z');
    expect(nextDeliveryTime(quiet('UTC'), at).toISOString()).toBe('2026-07-13T07:00:00.000Z');
  });

  it('02:00 local (midnight wrap) is deferred; 08:00 is not', () => {
    expect(nextDeliveryTime(quiet('UTC'), new Date('2026-07-12T02:00:00Z')).toISOString()).toBe(
      '2026-07-12T07:00:00.000Z',
    );
    const eight = new Date('2026-07-12T08:00:00Z');
    expect(nextDeliveryTime(quiet('UTC'), eight)).toEqual(eight);
  });

  it('same UTC instant, opposite outcomes in New York and Tokyo', () => {
    // 03:00 UTC = 23:00 in New York (in window) = 12:00 in Tokyo (outside).
    const at = new Date('2026-07-12T03:00:00Z');
    const ny = nextDeliveryTime(quiet('America/New_York'), at);
    expect(ny.getTime()).toBeGreaterThan(at.getTime());
    // Deferred to 07:00 America/New_York = 11:00 UTC in July (EDT).
    expect(ny.toISOString()).toBe('2026-07-12T11:00:00.000Z');
    const tokyo = nextDeliveryTime(quiet('Asia/Tokyo'), at);
    expect(tokyo).toEqual(at);
  });

  it('start === end or missing hours means no quiet window', () => {
    expect(nextDeliveryTime(prefs({ quietHoursStart: 5, quietHoursEnd: 5 }), NOON)).toEqual(NOON);
    expect(nextDeliveryTime(prefs(), NOON)).toEqual(NOON);
  });
});

describe('recipientsFor + fmtUsd', () => {
  it('one transfer notifies both parties, distinct kinds, distinct bodies', () => {
    const out = recipientsFor({
      eventId: 'e1',
      type: 'transfer.completed',
      aggregateId: 'txn_1',
      occurredAt: '2026-07-12T12:00:00Z',
      eventSeq: 1,
      payload: {
        transferId: 'txn_1',
        initiatorId: 'usr_a',
        counterpartyId: 'usr_b',
        amountCents: 2500,
        note: 'dinner',
      },
    });
    expect(out).toHaveLength(2);
    expect(out.map((r) => r.kind).sort()).toEqual(['transfer_received', 'transfer_sent']);
    expect(out.find((r) => r.kind === 'transfer_received')?.userId).toBe('usr_b');
    expect(out.find((r) => r.kind === 'transfer_sent')?.title).toBe('You sent $25.00');
    // data values are STRINGS only — integer-cent strings, nothing float-shaped.
    for (const r of out) {
      for (const v of Object.values(r.data)) {
        expect(typeof v).toBe('string');
        expect(v.includes('.')).toBe(false);
      }
    }
  });

  it('an un-notified type yields []; a notified type missing its subject throws', () => {
    expect(
      recipientsFor({
        eventId: 'e',
        type: 'ledger.posted',
        aggregateId: 'x',
        occurredAt: '',
        eventSeq: 1,
        payload: {},
      }),
    ).toEqual([]);
    expect(() =>
      recipientsFor({
        eventId: 'e',
        type: 'transfer.completed',
        aggregateId: 'x',
        occurredAt: '',
        eventSeq: 1,
        payload: { amountCents: 100, initiatorId: 'usr_a' }, // counterpartyId missing
      }),
    ).toThrow('counterpartyId');
  });

  it('fmtUsd is integer-only and sign-correct', () => {
    expect(fmtUsd(2500)).toBe('$25.00');
    expect(fmtUsd(5)).toBe('$0.05');
    expect(fmtUsd(-105)).toBe('-$1.05');
    expect(fmtUsd(999999999)).toBe('$9999999.99');
  });
});
