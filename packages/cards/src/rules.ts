/**
 * Split 14 §6.2–§6.3 — the pure half of the authorization decision: no I/O, so every rule and
 * the precedence between them is unit-tested exhaustively. The transaction re-runs these under
 * the card row lock; the pre-check runs them first only to skip the risk call for a purchase
 * that is declined anyway.
 */
import type { BlockableCategory, CardStatus, DeclineReason } from './types.ts';

/** User-blockable merchant categories, by ISO 18245 MCC. */
export const CATEGORY_MCCS: Readonly<Record<BlockableCategory, readonly string[]>> = {
  // Lotteries, licensed online casinos, licensed racing, betting.
  gambling: ['7800', '7801', '7802', '7995'],
  // Quasi-cash: crypto exchanges and money orders ride 6051.
  crypto: ['6051'],
  adult: ['5967', '7273'],
};

/** §2: cash access is outside the program (X3) — declined whatever the user's settings say. */
export const PROGRAM_BLOCKED_MCCS: readonly string[] = ['6010', '6011'];

export function categoryOf(mcc: string): BlockableCategory | null {
  for (const [category, mccs] of Object.entries(CATEGORY_MCCS) as [BlockableCategory, readonly string[]][]) {
    if (mccs.includes(mcc)) return category;
  }
  return null;
}

/** Hard ceiling on one authorization regardless of controls: the per-transaction cap. */
const MAX_AUTH_CENTS = 1_000_000;

export function validateAmount(amountCents: unknown, currency: unknown): DeclineReason | null {
  if (
    typeof amountCents !== 'number' ||
    !Number.isSafeInteger(amountCents) ||
    amountCents <= 0 ||
    amountCents > MAX_AUTH_CENTS
  ) {
    return 'invalid_amount';
  }
  if (currency !== 'USD') return 'currency_not_supported'; // X4
  return null;
}

/** A card is good through the last day of its expiry month (UTC). */
export function isExpired(expMonth: number, expYear: number, now: Date): boolean {
  const firstDayAfter = Date.UTC(expYear, expMonth, 1); // month is 0-based: expMonth = next month
  return now.getTime() >= firstDayAfter;
}

export function cardStateDecline(
  card: { status: CardStatus; expMonth: number; expYear: number },
  now: Date,
): DeclineReason | null {
  if (card.status === 'inactive') return 'card_inactive';
  if (card.status === 'frozen') return 'card_frozen';
  if (card.status === 'canceled') return 'card_canceled';
  if (isExpired(card.expMonth, card.expYear, now)) return 'card_expired';
  return null;
}

/**
 * Merchant category and the per-transaction limit. `totalCents` is the authorization's new
 * total — for an increment, the original plus the increment.
 */
export function controlsDecline(
  card: { perTxnLimitCents: number; blockedCategories: readonly BlockableCategory[] },
  mcc: string,
  totalCents: number,
): DeclineReason | null {
  if (PROGRAM_BLOCKED_MCCS.includes(mcc)) return 'merchant_category_blocked';
  const category = categoryOf(mcc);
  if (category !== null && card.blockedCategories.includes(category)) return 'merchant_category_blocked';
  if (totalCents > card.perTxnLimitCents) return 'exceeds_transaction_limit';
  return null;
}

/** The rolling-24h rule: authorized spend already counted plus this request. */
export function dailyLimitDecline(spentCents: number, requestCents: number, dailyLimitCents: number): DeclineReason | null {
  return spentCents + requestCents > dailyLimitCents ? 'exceeds_daily_limit' : null;
}

/**
 * §6.5 — how a posted clearing splits between the wallet and suspense. The wallet pays what
 * it can (nothing when frozen or closed — 10's freeze blocks plain debits); suspense fronts the
 * rest as a receivable. Pure, so the arithmetic is tested at its edges.
 */
export function splitClearing(
  amountCents: number,
  wallet: { status: 'active' | 'frozen' | 'closed'; availableCents: bigint },
): { walletCents: number; suspenseCents: number } {
  if (wallet.status !== 'active' || wallet.availableCents <= 0n) {
    return { walletCents: 0, suspenseCents: amountCents };
  }
  const covered = wallet.availableCents >= BigInt(amountCents) ? amountCents : Number(wallet.availableCents);
  return { walletCents: covered, suspenseCents: amountCents - covered };
}
