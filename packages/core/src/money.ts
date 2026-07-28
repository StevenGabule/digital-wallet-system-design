import { AppError } from './errors.ts';

/**
 * Money is integer cents in a branded `number`. There is deliberately no division and no
 * `fromFloat` — those are the two doors floats walk through. Do not add them.
 */
declare const MoneyBrand: unique symbol;
export type Money = number & { readonly [MoneyBrand]: 'Money' };

export const MONEY_MAX = 1_000_000_000_000; // $10,000,000,000.00 in cents
export const MONEY_MIN = -1_000_000_000_000;

export class MoneyError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super({
      code: 'money_invalid',
      httpStatus: 400,
      message,
      ...(details !== undefined ? { details } : {}),
    });
  }
}

/**
 * Overflow is an error — never a wrap, never a saturation. MONEY_MAX sits four orders of
 * magnitude below Number.MAX_SAFE_INTEGER, so a throw means a bug or an attack, never a
 * legitimate amount.
 */
function check(n: number, what: string): Money {
  if (!Number.isSafeInteger(n)) {
    throw new MoneyError(`${what} must be an integer number of cents`);
  }
  if (n < MONEY_MIN || n > MONEY_MAX) {
    throw new MoneyError(`${what} is out of range`);
  }
  return n as Money;
}

function requireSafeInt(n: number, what: string): number {
  if (!Number.isSafeInteger(n)) throw new MoneyError(`${what} must be a safe integer`);
  return n;
}

function fromCents(n: number): Money {
  return check(n, 'amount');
}

function parse(v: unknown): Money {
  // Numbers only: no coercion, no strings, no null, no objects.
  if (typeof v !== 'number') throw new MoneyError('amount must be a number of cents');
  return check(v, 'amount');
}

function allocate(a: Money, weights: readonly number[]): Money[] {
  if (a < 0) throw new MoneyError('allocate requires a non-negative total');
  if (weights.length === 0) throw new MoneyError('allocate requires at least one weight');

  let totalWeight = 0;
  for (const w of weights) {
    if (!Number.isSafeInteger(w) || w < 0) {
      throw new MoneyError('allocate weights must be non-negative safe integers');
    }
    totalWeight += w;
  }
  if (totalWeight === 0) throw new MoneyError('allocate requires at least one positive weight');

  // Largest remainder, earliest-index tie-break. `a * w` exceeds 2**53 for perfectly legal
  // inputs (MONEY_MAX split on bps-shaped weights), so the intermediate is BigInt: the
  // parts sum to `a` exactly by construction, not by rounding luck.
  const totalBig = BigInt(a);
  const weightBig = BigInt(totalWeight);
  const parts: number[] = [];
  const remainders: bigint[] = [];
  let distributed = 0;
  for (const w of weights) {
    const numerator = totalBig * BigInt(w);
    const q = Number(numerator / weightBig);
    parts.push(q);
    remainders.push(numerator % weightBig);
    distributed += q;
  }

  let leftover = a - distributed;
  const order = remainders
    .map((r, i) => ({ r, i }))
    .sort((x, y) => (x.r === y.r ? x.i - y.i : y.r > x.r ? 1 : -1));
  for (const { i } of order) {
    if (leftover <= 0) break;
    parts[i] = (parts[i] as number) + 1;
    leftover -= 1;
  }

  return parts.map((p) => check(p, 'allocated part'));
}

function format(a: Money): string {
  const sign = a < 0 ? '-' : '';
  const abs = Math.abs(a);
  const whole = Math.trunc(abs / 100);
  const cents = abs % 100;
  return `${sign}$${whole}.${String(cents).padStart(2, '0')}`;
}

export const Money: {
  readonly zero: Money;
  fromCents(n: number): Money;
  parse(v: unknown): Money;
  add(a: Money, b: Money): Money;
  sub(a: Money, b: Money): Money;
  neg(a: Money): Money;
  abs(a: Money): Money;
  mulInt(a: Money, k: number): Money;
  sum(xs: readonly Money[]): Money;
  cmp(a: Money, b: Money): -1 | 0 | 1;
  isZero(a: Money): boolean;
  min(a: Money, b: Money): Money;
  max(a: Money, b: Money): Money;
  percentOfBps(a: Money, bps: number): Money;
  allocate(a: Money, weights: readonly number[]): Money[];
  format(a: Money): string;
} = {
  zero: 0 as Money,
  fromCents,
  parse,
  add: (a, b) => check(a + b, 'sum'),
  sub: (a, b) => check(a - b, 'difference'),
  neg: (a) => check(-a, 'negation'),
  abs: (a) => check(Math.abs(a), 'absolute value'),
  mulInt: (a, k) => check(a * requireSafeInt(k, 'multiplier'), 'product'),
  // Every prefix sum is range-checked, so `sum` is deliberately order-dependent: a running
  // balance that transiently exceeds MONEY_MAX is a bug even if the final total does not.
  sum: (xs) => xs.reduce<Money>((acc, x) => check(acc + x, 'sum'), 0 as Money),
  cmp: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  isZero: (a) => a === 0,
  min: (a, b) => (a <= b ? a : b),
  max: (a, b) => (a >= b ? a : b),
  // Truncates toward zero, NOT Math.floor — they differ for negatives, and refund fee
  // legs are negative (§12.15). BigInt because `a * bps` exceeds 2**53 well inside the
  // legal domain (e.g. 950_000_000_001 at 9999 bps) and the division would then bring a
  // *rounded* product back into range — a silent one-cent error, not a throw. BigInt
  // division already truncates toward zero.
  percentOfBps: (a, bps) =>
    check(Number((BigInt(a) * BigInt(requireSafeInt(bps, 'bps'))) / 10_000n), 'percentage'),
  allocate,
  // Logs and statements only — never an input format.
  format,
};
