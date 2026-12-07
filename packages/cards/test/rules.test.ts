/** Split 14 §6.2–§6.5 — the pure rules, at their edges. No I/O, no config. */
import { describe, expect, it } from 'vitest';
import { containsLuhnValidPan } from '@app/rails';
import { networkId } from '../src/network-driver.ts';
import { parseNetworkMessage } from '../src/network.ts';
import {
  cardStateDecline,
  categoryOf,
  controlsDecline,
  dailyLimitDecline,
  isExpired,
  splitClearing,
  validateAmount,
} from '../src/rules.ts';

describe('validateAmount', () => {
  it('accepts a positive safe integer up to the $10,000 ceiling in USD', () => {
    expect(validateAmount(1, 'USD')).toBeNull();
    expect(validateAmount(1_000_000, 'USD')).toBeNull();
  });
  it.each([0, -5, 1.5, 1_000_001, Number.NaN, '100', null])('rejects %s as invalid_amount', (v) => {
    expect(validateAmount(v, 'USD')).toBe('invalid_amount');
  });
  it('an invalid amount outranks an unsupported currency', () => {
    expect(validateAmount(0, 'EUR')).toBe('invalid_amount');
    expect(validateAmount(100, 'EUR')).toBe('currency_not_supported');
  });
});

describe('isExpired / cardStateDecline', () => {
  it('a card is good through the last day of its expiry month (UTC)', () => {
    expect(isExpired(2, 2030, new Date('2030-02-28T23:59:59Z'))).toBe(false);
    expect(isExpired(2, 2030, new Date('2030-03-01T00:00:00Z'))).toBe(true);
    expect(isExpired(12, 2030, new Date('2030-12-31T23:59:59Z'))).toBe(false);
    expect(isExpired(12, 2030, new Date('2031-01-01T00:00:00Z'))).toBe(true);
  });
  it('status outranks expiry', () => {
    const now = new Date('2040-01-01T00:00:00Z');
    expect(cardStateDecline({ status: 'frozen', expMonth: 1, expYear: 2020 }, now)).toBe('card_frozen');
    expect(cardStateDecline({ status: 'inactive', expMonth: 1, expYear: 2050 }, now)).toBe('card_inactive');
    expect(cardStateDecline({ status: 'canceled', expMonth: 1, expYear: 2050 }, now)).toBe('card_canceled');
    expect(cardStateDecline({ status: 'active', expMonth: 1, expYear: 2020 }, now)).toBe('card_expired');
    expect(cardStateDecline({ status: 'active', expMonth: 1, expYear: 2050 }, now)).toBeNull();
  });
});

describe('controlsDecline', () => {
  const card = { perTxnLimitCents: 5_000, blockedCategories: ['gambling' as const] };
  it('cash access is blocked by the program whatever the user chose', () => {
    expect(controlsDecline({ ...card, blockedCategories: [] }, '6011', 100)).toBe('merchant_category_blocked');
    expect(controlsDecline({ ...card, blockedCategories: [] }, '6010', 100)).toBe('merchant_category_blocked');
  });
  it('a user-blocked category declines; an unblocked one passes', () => {
    expect(controlsDecline(card, '7995', 100)).toBe('merchant_category_blocked');
    expect(controlsDecline(card, '6051', 100)).toBeNull();
    expect(categoryOf('6051')).toBe('crypto');
    expect(categoryOf('5814')).toBeNull();
  });
  it('the category outranks the limit; the limit is inclusive', () => {
    expect(controlsDecline(card, '7995', 9_999_999)).toBe('merchant_category_blocked');
    expect(controlsDecline(card, '5814', 5_000)).toBeNull();
    expect(controlsDecline(card, '5814', 5_001)).toBe('exceeds_transaction_limit');
  });
});

describe('dailyLimitDecline', () => {
  it('spent plus this request may equal the limit, not exceed it', () => {
    expect(dailyLimitDecline(4_000, 1_000, 5_000)).toBeNull();
    expect(dailyLimitDecline(4_000, 1_001, 5_000)).toBe('exceeds_daily_limit');
  });
});

describe('splitClearing', () => {
  it('an active wallet pays what it can; suspense fronts the rest', () => {
    expect(splitClearing(1_000, { status: 'active', availableCents: 5_000n })).toEqual({ walletCents: 1_000, suspenseCents: 0 });
    expect(splitClearing(1_000, { status: 'active', availableCents: 1_000n })).toEqual({ walletCents: 1_000, suspenseCents: 0 });
    expect(splitClearing(1_000, { status: 'active', availableCents: 400n })).toEqual({ walletCents: 400, suspenseCents: 600 });
    expect(splitClearing(1_000, { status: 'active', availableCents: 0n })).toEqual({ walletCents: 0, suspenseCents: 1_000 });
    expect(splitClearing(1_000, { status: 'active', availableCents: -50n })).toEqual({ walletCents: 0, suspenseCents: 1_000 });
  });
  it('a frozen or closed wallet pays nothing', () => {
    expect(splitClearing(1_000, { status: 'frozen', availableCents: 5_000n })).toEqual({ walletCents: 0, suspenseCents: 1_000 });
    expect(splitClearing(1_000, { status: 'closed', availableCents: 5_000n })).toEqual({ walletCents: 0, suspenseCents: 1_000 });
  });
});

describe('parseNetworkMessage', () => {
  const base = { eventId: 'nev_1', cardToken: 'ictok_abcdefgh12345678' };
  it('an authorization keeps a bad amount for the DECISION to decline (not a 400)', () => {
    const m = parseNetworkMessage({ ...base, type: 'authorization.request', authorizationId: 'nau_1', amountCents: 'x', currency: 'USD', merchantName: 'A', merchantMcc: '5814' });
    expect(m).toMatchObject({ type: 'authorization.request', amountCents: 'x' });
  });
  it('a clearing or refund with a bad amount or currency is malformed (400): an obligation is never declined', () => {
    const clearing = { ...base, type: 'clearing', clearingId: 'ncl_1', authorizationId: null, currency: 'USD', merchantName: 'A', merchantMcc: '5814' };
    expect(() => parseNetworkMessage({ ...clearing, amountCents: 0 })).toThrow(/amountCents/);
    expect(() => parseNetworkMessage({ ...clearing, amountCents: 100, currency: 'EUR' })).toThrow(/USD/);
    expect(parseNetworkMessage({ ...clearing, amountCents: 100 })).toMatchObject({ final: true });
  });
  it('shape errors are 400s', () => {
    expect(() => parseNetworkMessage({ ...base, type: 'nope' })).toThrow(/unknown/);
    expect(() => parseNetworkMessage({ ...base, cardToken: '4111111111111111', type: 'clearing' })).toThrow(/cardToken/);
    expect(() =>
      parseNetworkMessage({ ...base, type: 'refund', refundId: 'r', amountCents: 1, currency: 'USD', merchantName: 'A', merchantMcc: '58' }),
    ).toThrow(/merchantMcc/);
  });
});

describe('the network driver ids', () => {
  it('are base32 and never trip the webhook PAN scan (10,000 samples)', () => {
    for (let i = 0; i < 10_000; i += 1) {
      const id = networkId('nev');
      expect(id).toMatch(/^nev_[0-9a-hjkmnp-tv-z]{16}$/);
      expect(containsLuhnValidPan(id)).toBe(false);
    }
  });
});
