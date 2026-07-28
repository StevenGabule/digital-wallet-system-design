import type { Money } from '@app/core';

/**
 * Split 02's domain vocabulary (spec §4.2).
 *
 * Money representation, deliberately split — see plan §3.4:
 *   - **Leg and transfer amounts are `Money`.** They are user-facing, bounded, and must go
 *     through the brand's range and integrality checks.
 *   - **Materialized account balances are `bigint`.** `fee_revenue` and the clearing
 *     singletons are running totals that only ever grow, and `Money.parse` throws above
 *     MONEY_MAX ($10B). Typing them as `Money` would make `getAccount` a latent throw for
 *     exactly the accounts finance cares about, and raising MONEY_MAX would weaken the
 *     overflow guard on user amounts to fix a cosmetic problem.
 * This is a recorded deviation from §4.2, which types `Account.balanceCents` as `Money`.
 */

export type AccountKind =
  | 'user_wallet'
  | 'funding_clearing'
  | 'payout_clearing'
  | 'merchant_payout'
  | 'fee_revenue'
  | 'suspense';

/** The kinds the database refuses to let go negative (`chk_accounts_no_overdraft`). */
export const CUSTOMER_FACING_KINDS = ['user_wallet', 'merchant_payout'] as const;

/**
 * Internal accounts are ALLOWED to go negative and that is the point: a negative
 * `funding_clearing` is exactly "money we have credited to wallets that the rail has not yet
 * delivered", which is a number finance wants to see, not an error.
 */
export const SINGLETON_KINDS = [
  'funding_clearing',
  'payout_clearing',
  'fee_revenue',
  'suspense',
] as const;

export type Direction = 'debit' | 'credit';

/**
 * Assigned at INSERT and never changed — like every other column on `ledger_entries`.
 * The apparent tension between "entries have a lifecycle state" and "no UPDATE, ever" is
 * resolved by posting MORE entries, not by mutating one:
 *   - `settled`            counts into `balance_cents`. Final.
 *   - `pending_settlement` counts into `pending_cents`. Reserved, not spendable.
 *   - `released`           counts into `pending_cents` as the negation. The mirror leg that
 *                          neutralizes a pending leg. Never posted alone.
 */
export type EntryState = 'pending_settlement' | 'settled' | 'released';

export type HoldState = 'pending' | 'settled' | 'released';

export interface Leg {
  accountId: string;
  direction: Direction;
  /** Always positive; `direction` carries the sign. A signed amount plus a direction is two
   *  sources of truth for one fact, and they eventually disagree. */
  amountCents: Money;
  /** Defaults to `'settled'`. */
  state?: EntryState;
}

export interface Account {
  id: string;
  kind: AccountKind;
  /** `null` for the four singletons; a `usr_`/merchant id otherwise. */
  ownerId: string | null;
  currency: 'USD';
  /** `bigint`, not `Money` — see the module docstring. Σ signed(settled legs). */
  balanceCents: bigint;
  /** `bigint`, signed. Σ signed legs in ('pending_settlement','released'). */
  pendingCents: bigint;
  status: AccountStatus;
  createdAt: Date;
}

export type AccountStatus = 'active' | 'frozen' | 'closed';

export interface Hold {
  id: string;
  accountId: string;
  amountCents: Money;
  currency: 'USD';
  state: HoldState;
  sagaId: string;
  placeRefId: string;
  resolveRefId: string | null;
  expiresAt: Date;
  createdAt: Date;
}

/** `available` is what a user may spend: settled balance, less any negative pending. */
export function availableCents(balanceCents: bigint, pendingCents: bigint): bigint {
  return balanceCents + (pendingCents < 0n ? pendingCents : 0n);
}
