/**
 * Split 14 §9 / requirements §8 — the drivable network side of the simulator. It plays the
 * processor calling US: it mints the processor's ids and signs each message exactly as the
 * real webhook would be signed (`t=…,v1=…`, HMAC-SHA256 over `${t}.${rawBody}`, 04's scheme).
 *
 * The ids are base32, never hex: hex is 62% digits, so a 32-character hex id carries a
 * Luhn-valid 13+ digit run often enough to trip the webhook's PAN scan — a simulator that
 * produces false positives would make the scan look broken.
 */
import { randomBytes } from 'node:crypto';
import { getConfig } from '@app/config';
import { type RailClock, signRailWebhook, SystemRailClock } from '@app/rails';
import type {
  AuthorizationRequestMessage,
  ClearingMessage,
  IncrementalAuthorizationMessage,
  NetworkMessage,
  RefundMessage,
  RepresentmentMessage,
  ReversalMessage,
} from './types.ts';

const B32 = '0123456789abcdefghjkmnpqrstvwxyz';

export function networkId(prefix: string): string {
  let out = '';
  for (const b of randomBytes(16)) out += B32.charAt(b & 31);
  return `${prefix}_${out}`;
}

export interface SignedNetworkMessage<M extends NetworkMessage = NetworkMessage> {
  message: M;
  rawBody: Buffer;
  signatureHeader: string;
}

export interface MerchantOpts {
  merchantName?: string;
  merchantMcc?: string;
  merchantCountry?: string | null;
}

export class IssuingNetworkDriver {
  readonly #clock: RailClock;
  readonly #secret: string | undefined;

  constructor(opts: { clock?: RailClock; secret?: string } = {}) {
    this.#clock = opts.clock ?? SystemRailClock;
    this.#secret = opts.secret;
  }

  /** Signs any body — including a deliberately malformed or tampered one. */
  async sign<M extends NetworkMessage>(message: M, rawBody?: string): Promise<SignedNetworkMessage<M>> {
    const body = rawBody ?? JSON.stringify(message);
    const at = Math.floor((await this.#clock.now()).getTime() / 1000);
    const secret = this.#secret ?? getConfig().cardIssuing.webhookSecret;
    return { message, rawBody: Buffer.from(body, 'utf8'), signatureHeader: signRailWebhook(body, at, secret) };
  }

  authorize(
    cardToken: string,
    opts: { amountCents: number; currency?: string; authorizationId?: string } & MerchantOpts,
  ): Promise<SignedNetworkMessage<AuthorizationRequestMessage>> {
    return this.sign({
      eventId: networkId('nev'),
      type: 'authorization.request',
      cardToken,
      authorizationId: opts.authorizationId ?? networkId('nau'),
      amountCents: opts.amountCents,
      currency: opts.currency ?? 'USD',
      merchantName: opts.merchantName ?? 'BLUE BOTTLE COFFEE',
      merchantMcc: opts.merchantMcc ?? '5814',
      merchantCountry: opts.merchantCountry === undefined ? 'US' : opts.merchantCountry,
    });
  }

  increment(
    cardToken: string,
    authorizationId: string,
    amountCents: number,
  ): Promise<SignedNetworkMessage<IncrementalAuthorizationMessage>> {
    return this.sign({
      eventId: networkId('nev'),
      type: 'authorization.incremental',
      cardToken,
      authorizationId,
      amountCents,
      currency: 'USD',
    });
  }

  reverse(
    cardToken: string,
    authorizationId: string,
    amountCents?: number,
  ): Promise<SignedNetworkMessage<ReversalMessage>> {
    return this.sign({
      eventId: networkId('nev'),
      type: 'authorization.reversal',
      cardToken,
      authorizationId,
      ...(amountCents !== undefined ? { amountCents } : {}),
    });
  }

  clear(
    cardToken: string,
    opts: {
      authorizationId: string | null;
      amountCents: number;
      final?: boolean;
      clearingId?: string;
      currency?: string;
    } & MerchantOpts,
  ): Promise<SignedNetworkMessage<ClearingMessage>> {
    return this.sign({
      eventId: networkId('nev'),
      type: 'clearing',
      cardToken,
      clearingId: opts.clearingId ?? networkId('ncl'),
      authorizationId: opts.authorizationId,
      amountCents: opts.amountCents,
      currency: opts.currency ?? 'USD',
      final: opts.final ?? true,
      merchantName: opts.merchantName ?? 'BLUE BOTTLE COFFEE',
      merchantMcc: opts.merchantMcc ?? '5814',
    });
  }

  refund(
    cardToken: string,
    opts: { amountCents: number; authorizationId?: string | null; refundId?: string } & MerchantOpts,
  ): Promise<SignedNetworkMessage<RefundMessage>> {
    return this.sign({
      eventId: networkId('nev'),
      type: 'refund',
      cardToken,
      refundId: opts.refundId ?? networkId('nrf'),
      authorizationId: opts.authorizationId ?? null,
      amountCents: opts.amountCents,
      currency: 'USD',
      merchantName: opts.merchantName ?? 'BLUE BOTTLE COFFEE',
      merchantMcc: opts.merchantMcc ?? '5814',
    });
  }

  /** Split 16 §4: the merchant answers a filed chargeback and takes `amountCents` back. */
  representChargeback(
    cardToken: string,
    opts: {
      networkCaseId: string;
      disputedNetworkTxnId: string;
      amountCents: number;
      networkTxnId?: string;
      reasonCode?: string;
    },
  ): Promise<SignedNetworkMessage<RepresentmentMessage>> {
    return this.sign({
      eventId: networkId('nev'),
      type: 'chargeback.representment',
      cardToken,
      networkCaseId: opts.networkCaseId,
      disputedNetworkTxnId: opts.disputedNetworkTxnId,
      networkTxnId: opts.networkTxnId ?? networkId('nrp'),
      amountCents: opts.amountCents,
      reasonCode: opts.reasonCode ?? 'credit_issued',
    });
  }
}
