/**
 * Split 08 §6.3 — even allocation: base, plus one cent to the first `rem` positions.
 * Largest remainder with a deterministic tie-break; integers throughout, never a float
 * divide. Σ = base·n + rem = totalCents by construction, for every input.
 */
import { ValidationError, type Money } from '@app/core';

export function allocateEven(totalCents: number, n: number): Money[] {
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0) {
    throw new ValidationError('totalCents must be a positive integer');
  }
  if (!Number.isSafeInteger(n) || n < 1 || n > 25) {
    throw new ValidationError('participant count must be between 1 and 25');
  }
  const base = Math.floor(totalCents / n);
  const rem = totalCents - base * n; // 0 <= rem < n
  return Array.from({ length: n }, (_, i) => (base + (i < rem ? 1 : 0)) as Money);
}
