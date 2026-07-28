import { AsyncLocalStorage } from 'node:async_hooks';
import { getConfig } from '@app/config';
import { AppError, log } from '@app/core';
import { currentContext } from '@app/core';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import {
  isConnectionError,
  isSerializationFailure,
  NestedTransactionError,
  SerializationFailure,
  TxInDoubt,
  TxRolledBack,
} from './errors.ts';
import { getPool } from './pool.ts';

declare const TxBrand: unique symbol;

/**
 * Nominal: the brand symbol and any constructor stay unexported, so `enqueueEvent(pool, …)`
 * is a compile error rather than a review comment (section 06 pins this with a compile
 * fixture).
 */
export interface Tx {
  readonly [TxBrand]: true;
  /** 1-based; `fn` may run more than once. */
  readonly attempt: number;
  /**
   * The isolation this transaction actually opened at.
   *
   * Added for split 02 (its spec §12.2): `postEntries` must refuse to run outside
   * SERIALIZABLE, because a ledger posting that silently ran at READ COMMITTED is the exact
   * bug that split exists to prevent. Without this field the only way to check is
   * `SHOW transaction_isolation` — a round trip on the hottest path in the system, and one
   * that reads like removable overhead to whoever profiles it later.
   *
   * PRECISELY: this is the isolation the caller **asked for**, which is what issued the
   * BEGIN. It is not a reading of `SHOW transaction_isolation`, and the difference shows if
   * `default_transaction_isolation` is ever raised server-side or per-role: a bare `BEGIN`
   * would then really be SERIALIZABLE while this still says `read committed`.
   *
   * That asymmetry is deliberate and safe. The false direction is impossible — asking for
   * serializable always issues `BEGIN ISOLATION LEVEL SERIALIZABLE`, so `'serializable'`
   * here is never a lie. The other way round merely makes `postEntries` refuse a
   * transaction that would have been acceptable, which is the right way to fail: 02's
   * guarantee is that the caller *declared* its intent, not that the server happened to be
   * configured favourably. `isolation.int.test.ts` asserts the field against `SHOW` and will
   * fail loudly if the server default is ever changed — that failure is information, not a
   * broken test.
   */
  readonly isolation: IsolationLevel;
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

/** `read committed` is Postgres' default, and what a bare `BEGIN` gives you. */
export type IsolationLevel = 'serializable' | 'read committed';

export interface TxOptions {
  readonly isolation?: 'serializable';
}

const depth = new AsyncLocalStorage<number>();

/**
 * The nominal brand stops the wrong *type* going in; this stops a live handle coming out.
 * `const t = await withTransaction(async tx => tx)` would otherwise leave a usable handle on
 * a connection that now belongs to someone else, executing in autocommit.
 */
function makeTx(
  client: PoolClient,
  attempt: number,
  isolation: IsolationLevel,
): { tx: Tx; invalidate: () => void } {
  let done = false;
  const tx = {
    attempt,
    isolation,
    query: <R extends QueryResultRow = QueryResultRow>(
      text: string,
      params?: readonly unknown[],
    ): Promise<QueryResult<R>> => {
      if (done) {
        return Promise.reject(
          new Error('Tx used after its transaction ended (the connection has been released)'),
        );
      }
      return client.query<R>(text, params as unknown[] | undefined);
    },
  } as unknown as Tx;
  return {
    tx,
    invalidate: () => {
      done = true;
    },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Two rules `fn` must obey:
 *
 *  1. **No non-database side effects.** It can run more than once. `enqueueEvent` is the
 *     sanctioned external-effect path precisely because it is a row that rolls back with
 *     everything else.
 *  2. **No blocking on an external system.** A pooled connection held across a partner call
 *     turns one slow partner into pool exhaustion.
 */
export async function withTransaction<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T> {
  // A silent join would make the retry loop re-run only the inner half of the work.
  if ((depth.getStore() ?? 0) > 0) throw new NestedTransactionError();

  const { db } = getConfig();
  const maxRetries = db.txMaxRetries;

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    // A FRESH connection each attempt — reusing an aborted one is how a "current transaction
    // is aborted" cascade starts. connect() is inside the try so a pool timeout or a refused
    // connection arrives as TxRolledBack (nothing committed) rather than a raw driver error
    // that no downstream branch recognises.
    let client: PoolClient;
    try {
      client = await getPool().connect();
    } catch (e) {
      throw e instanceof AppError ? e : new TxRolledBack(e);
    }

    // pg-pool removes its idle-error listener while a client is checked out. With zero
    // listeners, a hard socket death (`client.emit('error')` with no preceding ErrorMessage)
    // is an unhandled 'error' event and takes the process down — in exactly the scenarios
    // TxInDoubt exists for. pool.on('error') does NOT cover a checked-out client.
    const onClientError = (err: Error): void => {
      log.error({ err }, 'postgres client error during transaction');
    };
    client.on('error', onClientError);

    let committing = false;
    let released = false;
    // Exactly one release per connect(), on every path. A naive `finally { release() }`
    // combined with an in-catch release double-releases.
    const release = (err?: Error): void => {
      if (released) return;
      released = true;
      // Detach ONLY on the healthy path, where the client goes back into the pool and a
      // stale listener would accumulate across reuses. On the destroy path the client is
      // discarded, and a trailing socket 'error' still needs a handler — removing it there
      // reopens exactly the unhandled-'error' window this listener exists to close.
      if (err === undefined) client.removeListener('error', onClientError);
      client.release(err);
    };

    // Derived once, so `tx.isolation` and the BEGIN below can never describe different
    // transactions — the whole value of the field is that a caller can trust it.
    const isolation: IsolationLevel =
      opts?.isolation === 'serializable' ? 'serializable' : 'read committed';
    const { tx, invalidate } = makeTx(client, attempt, isolation);

    try {
      await client.query(
        isolation === 'serializable' ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN',
      );

      // SET LOCAL context for split 13's audit triggers. `true` (is_local) makes these
      // transaction-scoped, so they die with the transaction; one round trip.
      const ctx = currentContext();
      await client.query(
        `SELECT set_config('wallet.correlation_id', $1, true),
                set_config('wallet.request_id', $2, true),
                set_config('wallet.principal_id', $3, true)`,
        [ctx?.correlationId ?? '', ctx?.requestId ?? '', ctx?.principalId ?? ''],
      );

      const result = await depth.run(1, () => fn(tx));
      // Set as late as possible: an error raised while `fn` was still running is provably a
      // clean rollback, and must NOT be classified as in-doubt.
      committing = true;
      await client.query('COMMIT');
      invalidate();
      release();
      return result;
    } catch (e) {
      invalidate();

      // The connection died with COMMIT in flight: the outcome is genuinely unknown. No
      // rollback (there is nothing to talk to), no retry (it may have committed).
      if (committing && isConnectionError(e)) {
        release(e instanceof Error ? e : new Error(String(e)));
        throw new TxInDoubt(e);
      }

      try {
        await client.query('ROLLBACK');
        // A successful ROLLBACK leaves the connection reusable.
        release();
      } catch (rollbackError) {
        // Only a FAILED rollback means the connection is dead; destroy it.
        release(rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError)));
      }

      // A domain error passes through untouched. This check comes FIRST: an AppError whose
      // `code` happens to be '40001' (ConflictError takes a caller-supplied code) would
      // otherwise be retried five times and then replaced by SerializationFailure.
      if (e instanceof AppError) throw e;

      // 40001 and 40P01 only — a 23505 is a real conflict, not a retryable one.
      if (isSerializationFailure(e)) {
        if (attempt < maxRetries) {
          // Full jitter.
          const cap = Math.min(db.txRetryBaseMs * 2 ** (attempt - 1), db.txRetryCapMs);
          await sleep(Math.random() * cap);
          continue;
        }
        throw new SerializationFailure(maxRetries, e);
      }

      throw new TxRolledBack(e);
    }
  }

  // Unreachable while txMaxRetries >= 1, which config enforces.
  throw new SerializationFailure(maxRetries);
}
