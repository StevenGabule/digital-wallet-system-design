/**
 * Split 14 §4 / requirements §8 — the issuer processor: an interface, a trivial `Log`
 * implementation, and a drivable `Simulated` one. Selection is config (plan D6).
 *
 * Both are idempotent on `cardId`, like a real processor called with an idempotency key: a
 * retried provision returns the card it already made.
 */
import { createHmac } from 'node:crypto';
import { getConfig } from '@app/config';
import { log } from '@app/core';
import type {
  CardForm,
  CardIssuingProcessor,
  FileChargebackAnswer,
  FileChargebackRequest,
  ProvisionedCard,
} from './types.ts';

const B32 = '0123456789abcdefghjkmnpqrstvwxyz';

/**
 * Deterministic per card id: the same id always yields the same token, last4 and expiry.
 * KEYED, because the card id is public (every card response carries it) and the token must
 * not be computable from it (plan V8): an HMAC under the secret the processor already shares
 * with us, behind a label no webhook signature can take (those sign `${t}.${body}`, t all
 * digits). A real processor mints random tokens; only these stand-ins derive them.
 *
 * The token is base32, never hex — it rides inside every webhook body, and a hex run is
 * digit-heavy enough to trip the webhook's Luhn scan now and then (see network-driver.ts).
 */
function cardDetailsFor(cardId: string): ProvisionedCard {
  const digest = createHmac('sha256', getConfig().cardIssuing.webhookSecret)
    .update(`card-issuing:processor-token:v1:${cardId}`)
    .digest();
  const n = digest.readUInt32BE(0);
  const year = new Date().getUTCFullYear() + 3;
  let token = '';
  for (const b of digest.subarray(4, 28)) token += B32.charAt(b & 31);
  return {
    processorToken: `ictok_${token}`,
    brand: n % 2 === 0 ? 'visa' : 'mastercard',
    last4: String(n % 10_000).padStart(4, '0'),
    expMonth: (n % 12) + 1,
    expYear: year,
  };
}

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/**
 * Split 16 (plan D10): the stand-ins' filing answer, deterministic per chargeback id and keyed
 * like `cardDetailsFor`. LETTERS ONLY (review P3): `file()` scans the answer with findPanPath,
 * and a base32 digest now and then holds a Luhn-valid digit run, which would block that one
 * chargeback on every re-drive. A string with no digits cannot look like a PAN.
 */
function chargebackAnswerFor(chargebackId: string): { networkCaseId: string; networkTxnId: string } {
  const digest = createHmac('sha256', getConfig().cardIssuing.webhookSecret)
    .update(`card-issuing:chargeback:v1:${chargebackId}`)
    .digest();
  let caseId = '';
  for (const b of digest.subarray(0, 16)) caseId += LETTERS.charAt(b % 26);
  let txnId = '';
  for (const b of digest.subarray(16, 32)) txnId += LETTERS.charAt(b % 26);
  return { networkCaseId: `cbcase_${caseId}`, networkTxnId: `cbtxn_${txnId}` };
}

export class LogCardIssuingProcessor implements CardIssuingProcessor {
  async fileChargeback(req: FileChargebackRequest): Promise<FileChargebackAnswer> {
    log.info({ chargebackId: req.chargebackId, amountCents: req.amountCents }, 'log processor: chargeback filed');
    return { accepted: true, ...chargebackAnswerFor(req.chargebackId), respondByAt: null };
  }

  async provisionCard(req: { cardId: string; userId: string; form: CardForm }): Promise<ProvisionedCard> {
    const card = cardDetailsFor(req.cardId);
    // The token is redacted by 04's railLogRedaction paths; logging the card id is enough.
    log.info({ cardId: req.cardId, form: req.form }, 'log processor: card provisioned');
    return card;
  }
}

export type ProvisionScript = { outcome: 'ok' } | { outcome: 'fail' } | { outcome: 'timeout' };

/**
 * Split 16 (plan D10). `accept_then_timeout` is the ambiguous case: the network holds the
 * chargeback and we never heard back, so the re-drive must get the same acceptance.
 * `answer` overrides fields of an acceptance, to drive the PAN scan and the window.
 */
export type ChargebackScript =
  | { outcome: 'accept'; answer?: Partial<{ networkCaseId: string; networkTxnId: string; respondByAt: string | null }> }
  | { outcome: 'decline'; declineReason?: string }
  | { outcome: 'unavailable' }
  | { outcome: 'accept_then_timeout' };

/**
 * Drivable into its failure modes (requirements §8): queue outcomes with `script`; each
 * provision consumes one, defaulting to `ok`. A `timeout` throws after recording the card —
 * the realistic ambiguity, where the processor made the card and we never heard back.
 */
export class SimulatedCardIssuingProcessor implements CardIssuingProcessor {
  readonly #provisioned = new Map<string, ProvisionedCard>();
  readonly #script: ProvisionScript[] = [];
  readonly #chargebacks = new Map<string, FileChargebackAnswer>();
  readonly #chargebackScript: ChargebackScript[] = [];
  provisionCalls = 0;
  fileChargebackCalls: FileChargebackRequest[] = [];

  script(...outcomes: ProvisionScript[]): void {
    this.#script.push(...outcomes);
  }

  scriptChargebacks(...outcomes: ChargebackScript[]): void {
    this.#chargebackScript.push(...outcomes);
  }

  /** The answer the processor gave (or would give again) for a chargeback, for driving the
   *  network's side in tests: a representment names the case id from this answer. */
  chargebackAnswer(chargebackId: string): FileChargebackAnswer | undefined {
    return this.#chargebacks.get(chargebackId);
  }

  /** What the network holds, including chargebacks whose acceptance we never heard. */
  filedChargebackIds(): string[] {
    return [...this.#chargebacks.entries()].filter(([, a]) => a.accepted).map(([id]) => id);
  }

  async fileChargeback(req: FileChargebackRequest): Promise<FileChargebackAnswer> {
    this.fileChargebackCalls.push(req);
    const known = this.#chargebacks.get(req.chargebackId);
    if (known !== undefined) return known; // idempotent on chargebackId
    const step = this.#chargebackScript.shift() ?? { outcome: 'accept' };
    if (step.outcome === 'unavailable') throw new Error('simulated processor: unavailable');
    if (step.outcome === 'decline') {
      const declined: FileChargebackAnswer = { accepted: false, declineReason: step.declineReason ?? 'invalid_reason_code' };
      this.#chargebacks.set(req.chargebackId, declined);
      return declined;
    }
    const accepted: FileChargebackAnswer = {
      accepted: true,
      ...chargebackAnswerFor(req.chargebackId),
      respondByAt: null,
      ...(step.outcome === 'accept' ? step.answer : {}),
    };
    this.#chargebacks.set(req.chargebackId, accepted);
    if (step.outcome === 'accept_then_timeout') throw new Error('simulated processor: timed out');
    return accepted;
  }

  /** What the processor holds — including cards we never heard about (a timed-out provision). */
  provisionedCardIds(): string[] {
    return [...this.#provisioned.keys()];
  }

  async provisionCard(req: { cardId: string; userId: string; form: CardForm }): Promise<ProvisionedCard> {
    this.provisionCalls += 1;
    const existing = this.#provisioned.get(req.cardId);
    if (existing !== undefined) return existing; // idempotent on cardId
    const step = this.#script.shift() ?? { outcome: 'ok' };
    if (step.outcome === 'fail') throw new Error('simulated processor: provisioning rejected');
    const card = cardDetailsFor(req.cardId);
    this.#provisioned.set(req.cardId, card);
    if (step.outcome === 'timeout') throw new Error('simulated processor: timed out');
    return card;
  }
}

export function cardProcessorFromConfig(): CardIssuingProcessor {
  return getConfig().cardIssuing.processor === 'simulated'
    ? new SimulatedCardIssuingProcessor()
    : new LogCardIssuingProcessor();
}
