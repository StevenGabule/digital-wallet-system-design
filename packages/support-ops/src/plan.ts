/**
 * Split 10 §6.2–§6.4 — the reversing-entry construction, PURE over its inputs. Exactly one
 * function derives legs; `executeReversal` is its only production caller. No account id, no
 * direction, no amount enters from outside — everything is derived from the original group.
 */
import type { Money } from '@app/core';

export type ReversalShape =
  | 'full_reversal' | 'partial_reversal' | 'representment_restore' | 'suspense_write_off';

export interface OriginalLeg {
  readonly accountId: string;
  readonly accountKind: string;
  readonly direction: 'debit' | 'credit';
  readonly amountCents: number;
}

export interface ReversalLeg {
  readonly accountId: string;
  readonly direction: 'debit' | 'credit';
  readonly amountCents: Money;
}

export interface PlannedReversal {
  readonly legs: readonly ReversalLeg[];
  readonly shortfall: {
    readonly shortfallAccountId: string;
    readonly suspenseAccountId: string;
    readonly amountCents: Money;
  } | null;
}

/** §6.4: the two kinds that represent a real party's claim on custodied funds. */
const COVERAGE_CONSTRAINED = new Set(['user_wallet', 'merchant_payout']);
export const SUSPENSE_ACCOUNT = 'acc_suspense_usd';
export const FEE_REVENUE_ACCOUNT = 'acc_fee_revenue_usd';

/**
 * §6.3 pro-rata: the claimant-facing leg gets exactly A; every other leg gets
 * floor(Lᵢ·A/T); the residual lands on the largest such leg, ties broken on accountId
 * ascending — deterministic and reproducible from the stored inputs.
 */
export function allocatePartial(
  legs: readonly OriginalLeg[],
  claimantAccountId: string,
  amountCents: number,
  totalCents: number,
): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  const others = legs.filter((l) => l.accountId !== claimantAccountId);
  let allocated = 0;
  for (const l of others) {
    const share = Math.floor((l.amountCents * amountCents) / totalCents);
    out.set(l.accountId, share);
    allocated += share;
  }
  const residual = amountCents - allocated;
  if (residual > 0 && others.length > 0) {
    const largest = [...others].sort(
      (a, b) => b.amountCents - a.amountCents || (a.accountId < b.accountId ? -1 : 1),
    )[0] as OriginalLeg;
    out.set(largest.accountId, (out.get(largest.accountId) ?? 0) + residual);
  }
  out.set(claimantAccountId, amountCents);
  return out;
}

export interface PlanInput {
  readonly shape: Exclude<ReversalShape, 'suspense_write_off'>;
  /** The original group's legs (or, for representment_restore, the reversal group's). */
  readonly originalLegs: readonly OriginalLeg[];
  /** For partial: the claimant-facing account (dispute subject). Full mirrors everything. */
  readonly claimantAccountId?: string;
  readonly amountCents?: number;
  readonly totalCents: number;
  /** availableCents per coverage-constrained account being debited, read under lock. */
  readonly availableByAccount: ReadonlyMap<string, number>;
}

/**
 * §6.2 steps 2–5. Mirror with flipped direction; scale for partial; omit zero legs; apply
 * the coverage substitution to DEBIT legs against constrained accounts only. Credits are
 * never split — the claimant is made whole in full; only the RECOVERY is partial.
 */
export function planLegs(input: PlanInput): PlannedReversal {
  const amount = input.amountCents ?? input.totalCents;
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > input.totalCents) {
    throw new Error(`reversal amount ${amount} out of range (total ${input.totalCents})`);
  }
  const partialAmounts =
    input.shape === 'partial_reversal' && amount < input.totalCents
      ? allocatePartial(
          input.originalLegs,
          input.claimantAccountId ?? '',
          amount,
          input.totalCents,
        )
      : null;

  const legs: ReversalLeg[] = [];
  let shortfall: PlannedReversal['shortfall'] = null;

  for (const original of [...input.originalLegs].sort((a, b) =>
    a.accountId < b.accountId ? -1 : 1,
  )) {
    const cents = partialAmounts?.get(original.accountId) ?? original.amountCents;
    if (cents === 0) continue; // §6.2 step 4: postEntries never receives a zero leg
    const direction = original.direction === 'debit' ? 'credit' : 'debit';

    if (direction === 'debit' && COVERAGE_CONSTRAINED.has(original.accountKind)) {
      const available = input.availableByAccount.get(original.accountId) ?? 0;
      const covered = Math.min(Math.max(available, 0), cents);
      const uncovered = cents - covered;
      if (covered > 0) {
        legs.push({ accountId: original.accountId, direction, amountCents: covered as Money });
      }
      if (uncovered > 0) {
        legs.push({ accountId: SUSPENSE_ACCOUNT, direction, amountCents: uncovered as Money });
        if (shortfall !== null) {
          // Two constrained debits in one group would need two positions; no shipped
          // original produces that shape. Loud over silent.
          throw new Error('reversal plan produced two shortfalls in one group');
        }
        shortfall = {
          shortfallAccountId: original.accountId,
          suspenseAccountId: SUSPENSE_ACCOUNT,
          amountCents: uncovered as Money,
        };
      }
    } else {
      legs.push({ accountId: original.accountId, direction, amountCents: cents as Money });
    }
  }

  const sum = legs.reduce(
    (a, l) => a + (l.direction === 'credit' ? l.amountCents : -l.amountCents),
    0,
  );
  if (sum !== 0) throw new Error(`reversal plan does not balance: ${sum}`);
  return { legs, shortfall };
}

/** §6.4's one resolution shape: credit suspense / debit fee_revenue, always four-eyes. */
export function planWriteOff(amountCents: number): PlannedReversal {
  return {
    legs: [
      { accountId: SUSPENSE_ACCOUNT, direction: 'credit', amountCents: amountCents as Money },
      { accountId: FEE_REVENUE_ACCOUNT, direction: 'debit', amountCents: amountCents as Money },
    ],
    shortfall: null,
  };
}

/** §6.8's threshold predicate, computed at REQUEST time and frozen into the row. */
export function requiresFourEyes(input: {
  shape: ReversalShape;
  amountCents: number;
  opensSuspensePosition: boolean;
  thresholdCents: number;
}): boolean {
  if (input.shape === 'suspense_write_off') return true;
  if (input.opensSuspensePosition) return true;
  return input.amountCents >= input.thresholdCents;
}
