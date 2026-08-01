/**
 * `@app/hot-accounts` — split 12. One mechanism above an already-correct write path: writes
 * to a small named set of accounts are serialized through an SQS FIFO queue instead of
 * racing for one row lock, and the Redis balance cache is invalidated on every ledger commit.
 *
 * The load-bearing claim is what this split does NOT do: 02's sorted `FOR UPDATE` under
 * SERIALIZABLE remains the correctness mechanism for every write, queued or direct. If the
 * queue is empty, misrouted, drained early, doubly delivered or entirely bypassed, the
 * ledger is still exactly right — merely slower.
 */
export {
  ensureHotWriteQueues,
  HOT_DLQ,
  HOT_MAX_RECEIVES,
  HOT_QUEUE,
  hotQueueUrl,
} from './bootstrap.ts';
export {
  hotStateOf,
  refreshHotSnapshot,
  resetHotSnapshotForTests,
  routeFor,
  snapshotAgeMs,
  startHotSnapshotRefresh,
} from './snapshot.ts';
export { beginDemotion, listHotAccounts, promote } from './designation.ts';
export {
  postRouted,
  recordContention,
  sendHotWriteMessage,
  sendUnsentForGroup,
} from './post-routed.ts';
export {
  consumeHotWritesOnce,
  updateHotGauges,
  type ConsumeResult,
} from './consumer.ts';
export { getBalanceCached, invalidateBalances } from './balance-cache.ts';
export { sweepTerminalHotWrites, sweepUnsentHotWrites } from './sweeper.ts';
export { evaluateContention, evaluateDemotions } from './evaluator.ts';
export {
  registerPostingFinalizer,
  type FinalizerArgs,
  type PostingFinalizer,
} from './finalizers.ts';
export { hotAccountRoutes } from './routes.ts';
export {
  AccountAlreadyHotError,
  AccountNotHotError,
  DemotionInProgressError,
  HotAccountLimitReachedError,
  HotQueueUnavailableError,
  HotWriteNotFoundError,
  IneligiblePostingError,
} from './errors.ts';
export type {
  HotAccountView,
  HotState,
  HotWriteRow,
  RoutedPosting,
  RoutedResult,
  StoredPosting,
  TransactionHeader,
} from './types.ts';
