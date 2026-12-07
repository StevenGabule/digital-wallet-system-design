/**
 * Split 04 §4.7/§6.1 — the runtime PAN filter. Rejects any request whose body or query
 * holds a Luhn-valid 13–19 digit run with `400 pan_in_request_body`. Logs the FIELD PATH,
 * never the value — the realistic vector is a card number pasted into a payment memo.
 */
import type { preHandlerHookHandler } from 'fastify';
import { AppError, log } from '@app/core';

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

const DIGIT_RUN = /\d(?:[ -]?\d)*/g;

/**
 * A MAXIMAL digit run (spaces/hyphens allowed as separators) of PAN length that is
 * Luhn-valid. Whole-run semantics, not substring windows: windowing would flag nearly every
 * long digit run (each extra digit is another ~1-in-10 Luhn hit), turning ids and traces
 * into false positives.
 */
export function containsLuhnValidPan(text: string): boolean {
  for (const match of text.match(DIGIT_RUN) ?? []) {
    const digits = match.replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) return true;
  }
  return false;
}

/**
 * The PATH of the first Luhn-valid PAN in a parsed value — never the value — or undefined.
 * Scans parsed values, so it sees what a raw-bytes scan cannot: a digit behind a JSON escape
 * (`\u0034`) or a number in exponent form (14 plan V8). Object keys are scanned too, BEFORE
 * they can join a path: a PAN-bearing key would otherwise be logged by the guard refusing it.
 */
export function findPanPath(value: unknown, path = ''): string | undefined {
  if (typeof value === 'string') {
    return containsLuhnValidPan(value) ? path : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return containsLuhnValidPan(String(value)) ? path : undefined;
  }
  if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) {
      const hit = findPanPath(v, `${path}[${i}]`);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      if (containsLuhnValidPan(k)) return path === '' ? '(key)' : `${path}.(key)`;
      const hit = findPanPath(v, path === '' ? k : `${path}.${k}`);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

export function panGuard(): preHandlerHookHandler {
  return async function panGuardHandler(request): Promise<void> {
    const bodyHit = findPanPath(request.body, 'body');
    const queryHit = bodyHit ?? findPanPath(request.query, 'query');
    if (queryHit !== undefined) {
      log.warn({ path: queryHit }, 'pan-like value rejected'); // the PATH, never the value
      throw new AppError({
        code: 'pan_in_request_body',
        httpStatus: 400,
        message: 'a card number must never be sent to this API',
      });
    }
  };
}

/** Pino redaction paths — merged into the logger config by consumers. */
export const railLogRedaction: string[] = [
  'pan', 'cardNumber', 'cvv', 'cvc', 'track1', 'track2', 'accountNumber',
  'providerToken', 'processorToken', 'linkToken',
  '*.pan', '*.cardNumber', '*.cvv', '*.cvc', '*.track1', '*.track2', '*.accountNumber',
  '*.providerToken', '*.processorToken', '*.linkToken',
];
