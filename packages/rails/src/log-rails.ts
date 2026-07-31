/** Split 04 — Log implementations: structured lines, happy-path behavior, dev default. */
import { log, type Money } from '@app/core';
import type { Tx } from '@app/db';
import { SimulatedBankRail } from './sim/bank.ts';
import { SimulatedCardRail } from './sim/card.ts';
import type { RailClock } from './clock.ts';
import type {
  AchRequest,
  BankAccountRef,
  BankRail,
  CardAuthRequest,
  CardRail,
  CardRef,
  RailOperation,
  SettlementFileRef,
} from './types.ts';

/**
 * The Log rails DELEGATE to the simulators with the default (settle/approve) programs and
 * add a structured line per call — durable rows and idempotency behave identically, which
 * is what a dev default must do; only the drivable control surface is absent.
 */
export class LogBankRail implements BankRail {
  readonly #inner: SimulatedBankRail;

  constructor(opts: { clock: RailClock }) {
    this.#inner = new SimulatedBankRail(opts);
  }

  async debit(tx: Tx, req: AchRequest): Promise<RailOperation> {
    log.info({ kind: 'ach_debit', amountCents: Number(req.amount) }, 'bank rail call (log)');
    return this.#inner.debit(tx, req);
  }

  async credit(tx: Tx, req: AchRequest): Promise<RailOperation> {
    log.info({ kind: 'ach_credit', amountCents: Number(req.amount) }, 'bank rail call (log)');
    return this.#inner.credit(tx, req);
  }

  exchangeLinkToken(req: { userId: string; linkToken: string }): Promise<BankAccountRef> {
    return this.#inner.exchangeLinkToken(req);
  }

  initiateMicroDeposits(
    tx: Tx,
    req: { fundingSourceId: string; userId: string },
  ): Promise<RailOperation> {
    return this.#inner.initiateMicroDeposits(tx, req);
  }

  getOperation(railOpId: string): Promise<RailOperation | null> {
    return this.#inner.getOperation(railOpId);
  }

  cancel(tx: Tx, railOpId: string): Promise<boolean> {
    return this.#inner.cancel(tx, railOpId);
  }

  generateReturnFile(businessDate: string): Promise<SettlementFileRef> {
    return this.#inner.generateReturnFile(businessDate);
  }

  generateSettlementReport(businessDate: string): Promise<SettlementFileRef> {
    return this.#inner.generateSettlementReport(businessDate);
  }
}

export class LogCardRail implements CardRail {
  readonly #inner: SimulatedCardRail;

  constructor(opts: { clock: RailClock }) {
    this.#inner = new SimulatedCardRail(opts);
  }

  exchangeProcessorToken(req: { userId: string; processorToken: string }): Promise<CardRef> {
    return this.#inner.exchangeProcessorToken(req);
  }

  async authorize(tx: Tx, req: CardAuthRequest): Promise<RailOperation> {
    log.info({ kind: 'card_auth', amountCents: Number(req.amount) }, 'card rail call (log)');
    return this.#inner.authorize(tx, req);
  }

  capture(
    tx: Tx,
    req: { railIdempotencyKey: string; railOpId: string; amount: Money },
  ): Promise<RailOperation> {
    return this.#inner.capture(tx, req);
  }

  voidAuthorization(tx: Tx, railOpId: string): Promise<RailOperation> {
    return this.#inner.voidAuthorization(tx, railOpId);
  }

  refund(
    tx: Tx,
    req: { railIdempotencyKey: string; railOpId: string; amount: Money; refId: string },
  ): Promise<RailOperation> {
    return this.#inner.refund(tx, req);
  }

  getOperation(railOpId: string): Promise<RailOperation | null> {
    return this.#inner.getOperation(railOpId);
  }

  generateSettlementReport(businessDate: string): Promise<SettlementFileRef> {
    return this.#inner.generateSettlementReport(businessDate);
  }
}
