import type { Principal } from '@app/auth';
import type { Money } from '@app/core';
import { query } from '@app/db';
import { RiskUnavailableError } from './errors.ts';
import type { Leg } from './types.ts';

// ── Risk (§4.6) ───────────────────────────────────────────────────────────────────────────

export interface RiskContext {
  // 'card_authorization' — split 14 (plan D4): the principal is the cardholder, the
  // idempotency key the processor's event id, so a redelivery never double-counts velocity.
  action: 'p2p_transfer' | 'topup' | 'withdrawal' | 'merchant_payment' | 'card_authorization';
  principal: Principal;
  fromAccountId: string;
  toAccountId: string;
  amountCents: Money;
  currency: 'USD';
  idempotencyKey: string;
  correlationId: string;
  occurredAt: Date;
  deviceId?: string;
  ipAddress?: string;
}

export interface RiskDecision {
  decision: 'allow' | 'block';
  reason?: string;
}

export interface RiskGate {
  assess(ctx: RiskContext): Promise<RiskDecision>;
}

/**
 * SEAM NOTICE FOR SPLIT 06. 02 declares `RiskGate` and ships this so the split is buildable
 * and testable with no risk service in existence. 06 provides the real implementation and it
 * is injected at the composition root of `services/ledger`. **Nothing in 02 changes when 06
 * lands** — no new call site, no new import in the posting path, no signature change. If 06
 * needs a field that is not on `RiskContext`, that is a change to this interface here and a
 * version bump of `@app/ledger`, not a second interface.
 */
export const allowAllRiskGate: RiskGate = {
  async assess() {
    return { decision: 'allow' };
  },
};

export const RISK_DEADLINE_MS = 50;

/**
 * The two rules 02 enforces around the seam, which 06 does not get to relax:
 *
 *  1. **Called before the transaction opens, never inside it.** Holding account row locks
 *     across a network call to another service converts a slow dependency into ledger-wide
 *     lock contention. The risk decision is an INPUT to the posting, not a step in it. That
 *     rule is enforced by call-site placement in `services/ledger`, and asserted by test.
 *  2. **50 ms deadline, fail CLOSED.** On timeout 02 synthesizes a block → `503
 *     risk_unavailable`. A value-banded fail-open belongs in 06's implementation returning
 *     `allow`, never in 02 reinterpreting a timeout.
 */
export async function assessWithDeadline(
  gate: RiskGate,
  ctx: RiskContext,
  deadlineMs = RISK_DEADLINE_MS,
): Promise<RiskDecision> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), deadlineMs);
    // Do not keep the process alive for a risk timer — services shut down on SIGTERM and a
    // pending 50 ms handle would be a spurious open handle in tests.
    timer.unref?.();
  });

  try {
    const outcome = await Promise.race([gate.assess(ctx), timeout]);
    if (outcome === 'timeout') throw new RiskUnavailableError();
    return outcome;
  } catch (e) {
    if (e instanceof RiskUnavailableError) throw e;
    // A gate that THROWS is as unavailable as one that hangs. Fail closed either way —
    // interpreting an exception as "allow" is how a risk outage becomes a fraud incident.
    throw new RiskUnavailableError();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ── Identity gate (split 03, plan D3) ─────────────────────────────────────────────────────

export interface IdentityScreeningHandle {
  /** MUST be called inside the same withTransaction that posts the entries. */
  persist(tx: import('@app/db').Tx): Promise<void>;
}

/**
 * SEAM NOTICE FOR SPLIT 03, mirroring the RiskGate seam above. 02 declares the port and
 * ships this allow-all so the split stays buildable with no KYC package in existence; 03
 * provides the real implementation (`p2pIdentityGate` in `@app/kyc`), injected at the
 * composition root of `services/ledger`. It throws 03's errors (`kyc_required`,
 * `recipient_kyc_required`, `sanctions_block`, `sanctions_review`, `screening_unavailable`)
 * — 02 maps nothing and swallows nothing.
 *
 * Call placement rules match the risk gate's: before the transaction opens, never inside
 * it; `persist(tx)` inside the posting transaction so evidence and entries share a fate.
 */
export interface IdentityGate {
  screen(input: {
    refId: string;
    initiatorUserId: string;
    counterpartyUserIds: readonly string[];
    amountCents: Money;
  }): Promise<IdentityScreeningHandle>;
}

export const allowAllIdentityGate: IdentityGate = {
  async screen() {
    return {
      async persist() {
        /* nothing to persist */
      },
    };
  },
};

// ── Identity (§4.6) ───────────────────────────────────────────────────────────────────────

/** One function wide, so 02 never selects from 03's tables directly. */
export interface WalletDirectory {
  resolveByHandle(handle: string): Promise<{ userId: string; accountId: string } | null>;
  resolveByPhone(phoneE164: string): Promise<{ userId: string; accountId: string } | null>;
}

interface DirectoryRow {
  user_id: string;
  account_id: string;
}

/** Backed by the `wallet_directory` view over `accounts` joined to 01's `users`. */
export const postgresWalletDirectory: WalletDirectory = {
  async resolveByHandle(handle) {
    // Handles are case-insensitive for humans — `@Jane` and `@jane` are one person — but the
    // stored value is lowercase (users_handle_shape CHECKs `^[a-z0-9_]{3,30}$`), so
    // lowercasing the INPUT is the whole normalization. A leading '@' is UI sugar.
    const normalized = handle.replace(/^@/, '').toLowerCase();
    const { rows } = await query<DirectoryRow>(
      'SELECT user_id, account_id FROM wallet_directory WHERE handle = $1',
      [normalized],
    );
    const row = rows[0];
    return row === undefined ? null : { userId: row.user_id, accountId: row.account_id };
  },

  async resolveByPhone(phoneE164) {
    const { rows } = await query<DirectoryRow>(
      'SELECT user_id, account_id FROM wallet_directory WHERE phone_e164 = $1',
      [phoneE164],
    );
    const row = rows[0];
    return row === undefined ? null : { userId: row.user_id, accountId: row.account_id };
  },
};

// ── Hot routing (split 12) ────────────────────────────────────────────────────────────────

/**
 * Split 12's seam, injected at the composition root exactly like `RiskGate`: `@app/ledger`
 * cannot import `@app/hot-accounts` (which imports this package), so the transfer endpoint
 * takes the port and `services/ledger` provides the adapter. Absent ⇒ every write is
 * direct, which is 02's shipped behaviour unchanged.
 */
export interface HotRoutedHeader {
  transactionId: string;
  type: 'p2p_transfer';
  initiatorId: string;
  counterpartyId: string | null;
  amountCents: Money;
  currency: 'USD';
  note: string | null;
}

export type HotRoutedOutcome =
  | {
      outcome: 'posted';
      refId: string;
      balances: Record<string, { availableCents: Money; pendingCents: Money }>;
    }
  | { outcome: 'queued'; hotWriteId: string; refId: string; transactionId: string | null };

export interface HotRouter {
  /** null ⇒ post directly. Otherwise the MessageGroupId this posting serializes behind. */
  routeFor(accountIds: readonly string[]): string | null;
  postRouted(p: {
    refId: string;
    legs: readonly Leg[];
    header: HotRoutedHeader | null;
    events: readonly { type: string; aggregateId: string; payload: unknown }[];
    principalId: string;
  }): Promise<HotRoutedOutcome>;
  /** §6.5 — one INCR per participant after a contended transaction; fire-and-forget. */
  recordContention(accountIds: readonly string[]): Promise<void>;
  /** §6.7 — COMMIT → INCR + DEL, awaited before the HTTP response. */
  invalidateBalances(accountIds: readonly string[]): Promise<void>;
}
