/**
 * `@app/ledger` — split 02. The double-entry ledger and its primitives.
 *
 * ─────────────────────────────────────────────────────────────────────────────────────────
 * READ THIS BEFORE CALLING `postEntries` FROM ANYWHERE THAT IS NOT AN HTTP HANDLER.
 * ─────────────────────────────────────────────────────────────────────────────────────────
 *
 * Spec §6.11 says `postEntries` takes "a `Tx` and nothing else — no request context, no
 * ambient async-local state", so that split 12 can put it behind an SQS FIFO consumer per
 * hot account. Spec §6.3 step 5 has it call `enqueueEvent`, and 01's `enqueueEvent` THROWS
 * when there is no ambient `RequestContext` (`outbox_events.correlation_id` is NOT NULL).
 *
 * Both cannot be literally true. The resolution (plan §3.5) is that §6.11 forbids ambient
 * state **of 02's own invention** — no request object, no principal, no wallet id read out
 * of an ALS this package owns. The correlation id is 01's cross-cutting trace concern, and
 * every entry point into the ledger is responsible for establishing it:
 *
 *   - HTTP handlers get it free from `@app/http`'s `requestContextPlugin`.
 *   - The hold-expiry sweeper wraps each tick in `runWithContext`. It is not under a request.
 *   - Any test calling `postEntries` directly must wrap itself the same way.
 *   - **Split 12's queue consumer must wrap each message in `runWithContext`** before calling
 *     `postEntries`. This is a written contract, recorded here so it is inherited by reading
 *     rather than by a production stack trace.
 *
 * Beyond that, §6.11 holds and must keep holding: the ledger's write path stays callable
 * from a queue consumer.
 */

export {
  CHART_OF_ACCOUNTS,
  ensureChartOfAccounts,
  type Queryable,
} from './chart-of-accounts.ts';

export { claimExpiredHolds, placeHold, releaseHold, settleHold } from './holds.ts';
export { releasePendingRef, settleRef } from './settle-ref.ts';

export { getAccount, getBalance, openAccount, resumAccount } from './accounts.ts';

export { ledgerRoutes } from './routes.ts';
export {
  type DriftRow,
  ensurePartitionRunway,
  findDrift,
  PARTITION_RUNWAY_ALARM_DAYS,
  partitionRunwayDays,
  reportPartitionRunway,
  wholeLedgerSum,
} from './drift.ts';
export { mintP2pQr, type P2pQrPayload, verifyP2pQr } from './qr.ts';
export {
  executeP2PTransferInTx,
  executeTransfer,
  type P2PTransferInput,
  type P2PTransferResult,
  type QueuedTransferResult,
  type TransferClientFacts,
  type TransferDeps,
  type TransferRequest,
  type TransferResult,
} from './transfers.ts';

export {
  allowAllIdentityGate,
  allowAllRiskGate,
  assessWithDeadline,
  type HotRoutedHeader,
  type HotRoutedOutcome,
  type HotRouter,
  type IdentityGate,
  type IdentityScreeningHandle,
  postgresWalletDirectory,
  RISK_DEADLINE_MS,
  type RiskContext,
  type RiskDecision,
  type RiskGate,
  type WalletDirectory,
} from './ports.ts';

// `postEntriesUnsorted` is deliberately NOT re-exported: it is the negative control for the
// deadlock proof and belongs to the concurrency test, not to the public surface.
export {
  postEntries,
  type PostEntriesArgs,
  type PostingBalances,
  type PostingResult,
} from './post-entries.ts';

export {
  type Account,
  type AccountKind,
  type AccountStatus,
  availableCents,
  CUSTOMER_FACING_KINDS,
  type Direction,
  type EntryState,
  type Hold,
  type HoldState,
  isCustomerFacing,
  type Leg,
  SINGLETON_KINDS,
} from './types.ts';

export {
  AccountNotActiveError,
  AccountNotFoundError,
  AmountOutOfRangeError,
  CurrencyMismatchError,
  DuplicateLegError,
  ForbiddenWalletError,
  HoldExpiredError,
  HoldNotFoundError,
  HoldNotPendingError,
  InsufficientFundsError,
  InvalidAmountError,
  InvalidQrPayloadError,
  LedgerError,
  NotInSerializableTransactionError,
  QrAmountMismatchError,
  RecipientNotFoundError,
  RefIdAlreadyPostedError,
  RiskBlockedError,
  RiskUnavailableError,
  SelfTransferError,
  SerializationRetriesExhaustedError,
  UnbalancedPostingError,
} from './errors.ts';
