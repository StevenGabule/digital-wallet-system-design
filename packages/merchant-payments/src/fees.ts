/**
 * Split 07 §6.1/§6.5 — the fee arithmetic. Pure, no I/O, integer arithmetic throughout.
 *
 * THE rounding rule, stated once and owned here: round the fee half-up to the nearest cent,
 * then define the net as `amount − fee`. Only one side of the split is ever rounded; the
 * other is a subtraction. A cent cannot be lost or invented because there is no second
 * rounding to disagree with the first.
 */
import { AppError } from '@app/core';

export interface FeeSchedule {
  readonly bps: number; // 0..10000
  readonly fixedCents: number; // >= 0
}

export interface FeeSplit {
  readonly amountCents: number;
  readonly feeCents: number;
  readonly netCents: number; // always amountCents - feeCents, never independently rounded
}

export class AmountBelowMinimumError extends AppError {
  constructor(amountCents: number, feeCents: number) {
    super({
      code: 'amount_below_minimum',
      httpStatus: 422,
      message: 'the amount does not clear the fee',
      details: { amountCents, feeCents },
    });
  }
}

/** Half-up on the fee only; net is the residual. */
export function computeFeeSplit(amountCents: number, { bps, fixedCents }: FeeSchedule): FeeSplit {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new AppError({ code: 'refund_amount_invalid', httpStatus: 422, message: 'amount must be a positive integer' });
  }
  // Half-up on a non-negative integer, done in integers. No floats, ever.
  const variable = Math.floor((amountCents * bps + 5000) / 10000);
  const feeCents = variable + fixedCents;
  if (feeCents >= amountCents) throw new AmountBelowMinimumError(amountCents, feeCents);
  return { amountCents, feeCents, netCents: amountCents - feeCents }; // residual
}

/**
 * §6.5 — cumulative rounding for partial refunds: round the CUMULATIVE fee and take the
 * difference, so a sequence of partial refunds sums to exactly the original fee.
 * Per-refund rounding fails this (333+333+334 against 1000 @ 250bps → 8+8+8 = 24 ≠ 25).
 */
export function computeRefundSplit(args: {
  originalAmountCents: number;
  originalFeeCents: number;
  alreadyRefundedCents: number;
  alreadyRefundedFeeCents: number;
  refundAmountCents: number;
}): { feeCents: number; netCents: number } {
  const cumulative = args.alreadyRefundedCents + args.refundAmountCents;
  // half-up of F·cumR/A, in integers.
  const targetFee = Math.floor(
    (args.originalFeeCents * cumulative * 2 + args.originalAmountCents) /
      (args.originalAmountCents * 2),
  );
  const feeCents = targetFee - args.alreadyRefundedFeeCents;
  return { feeCents, netCents: args.refundAmountCents - feeCents };
}

// ── Leg construction (§6.1) ───────────────────────────────────────────────────────────────

export interface CaptureLeg {
  accountId: string;
  direction: 'debit' | 'credit';
  amountCents: number;
}

/** 3 legs when feeCents > 0, 2 legs when it is 0. Never a zero-amount leg. */
export function buildCaptureLegs(args: {
  payerAccountId: string;
  merchantPayoutAccountId: string;
  feeRevenueAccountId: string;
  split: FeeSplit;
}): CaptureLeg[] {
  const legs: CaptureLeg[] = [
    { accountId: args.payerAccountId, direction: 'debit', amountCents: args.split.amountCents },
    {
      accountId: args.merchantPayoutAccountId,
      direction: 'credit',
      amountCents: args.split.netCents,
    },
  ];
  if (args.split.feeCents > 0) {
    legs.push({
      accountId: args.feeRevenueAccountId,
      direction: 'credit',
      amountCents: args.split.feeCents,
    });
  }
  return legs;
}

/** Exact mirror of buildCaptureLegs for the refunded portion. Omits zero legs (§6.5). */
export function buildRefundLegs(args: {
  payerAccountId: string;
  merchantPayoutAccountId: string;
  feeRevenueAccountId: string;
  split: { amountCents: number; feeCents: number; netCents: number };
}): CaptureLeg[] {
  const legs: CaptureLeg[] = [
    { accountId: args.payerAccountId, direction: 'credit', amountCents: args.split.amountCents },
  ];
  if (args.split.netCents > 0) {
    legs.push({
      accountId: args.merchantPayoutAccountId,
      direction: 'debit',
      amountCents: args.split.netCents,
    });
  }
  if (args.split.feeCents > 0) {
    legs.push({
      accountId: args.feeRevenueAccountId,
      direction: 'debit',
      amountCents: args.split.feeCents,
    });
  }
  return legs;
}
