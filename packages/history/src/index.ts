/** `@app/history` — split 09. Surface grows per stage; see plan.md. */
export {
  ensureMonthlyIndices,
  ensureReadSideQueues,
  INDEX_DLQ,
  INDEX_QUEUE,
  INDEXED_TYPES,
  NOTIFIED_TYPES,
  NOTIFY_DLQ,
  NOTIFY_QUEUE,
  readSideQueueUrl,
} from './bootstrap.ts';
export { enrichEvents, txnRefOf, type RawIndexableEvent } from './enrich.ts';
export {
  consumeIndexerOnce,
  indexBatch,
  page1CacheKey,
  type ConsumeOutcome,
  type IndexResult,
} from './indexer.ts';
export { breakerOpen, HistoryUnavailableError, osRequest, resetBreaker } from './os-client.ts';
export {
  getTransaction,
  normalizeFilters,
  searchHistory,
  TransactionForbiddenError,
  TransactionNotFoundError,
  type SearchArgs,
} from './search.ts';
export { historyRoutes } from './routes.ts';
export { backfillReindex, swapReadAlias, type BackfillResult } from './reindex.ts';
export {
  monthlyIndexName,
  READ_ALIAS,
  TXN_INDEX_MAPPING,
  TXN_INDEX_SETTINGS,
  WRITE_ALIAS,
} from './mapping.ts';
export { missingEnvelopeField, projectEvent } from './project.ts';
export {
  decodeCursor,
  encodeCursor,
  filterFingerprint,
  InvalidCursorError,
  type CursorPayload,
} from './cursor.ts';
export type {
  Counterparty,
  HistoryFilters,
  HistoryItem,
  HistoryMeta,
  HistoryPage,
  NormalizedParty,
  NormalizedTxnEvent,
  PartyDisplay,
  TxnDirection,
  TxnDoc,
  TxnStatus,
  TxnType,
} from './types.ts';
