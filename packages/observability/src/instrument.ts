/**
 * Split 13 §6.2/§6.6 — composition-root wrappers. `instrumentPostEntries` wraps 02's
 * `postEntries` where it is injected/re-exported by a service, producing the
 * `ledger.postEntries` span, the per-attempt `tx.attempt[n]` spans and the `ledger_write`
 * SLI in ONE place, so the counter and the trace can never disagree about what happened.
 *
 * Deliberate simplification (plan D6): per-statement spans (`accounts.lock`,
 * `entries.insert`, …) require patching pg internals; the attempt-level span carries the
 * `pg_code` of a failed attempt, which is what the "where did the time go" question needs.
 */
import { getConfig } from '@app/config';
import { TxInDoubt } from '@app/db';
import type { Tx } from '@app/db';
import { recordOutcome } from './sli.ts';
import { withSpan } from './tracing.ts';

type PostEntriesLike<A, R> = (tx: Tx, args: A) => Promise<R>;

export function instrumentPostEntries<A extends { refId: string; legs: readonly unknown[] }, R>(
  postEntries: PostEntriesLike<A, R>,
): PostEntriesLike<A, R> {
  return async (tx, args) =>
    withSpan(
      'ledger.postEntries',
      async (span) => {
        span.setAttribute('refId', args.refId);
        span.setAttribute('legs', args.legs.length);
        span.setAttribute('attempts', tx.attempt);
        return withSpan(
          `tx.attempt[${tx.attempt}]`,
          async () => {
            try {
              const result = await postEntries(tx, args);
              recordOutcome('ledger_write', true);
              return result;
            } catch (e) {
              // §6.6: TxInDoubt counts BAD — "we do not know" is not "we succeeded". A
              // retryable 40001 is NOT an SLI event (the retry is the same logical call)
              // — unless this was the FINAL attempt, in which case the client sees the
              // 503 write_conflict and it counts bad.
              const code = (e as { code?: unknown }).code;
              const retryable = code === '40001' && tx.attempt < getConfig().db.txMaxRetries;
              if (e instanceof TxInDoubt || !retryable) {
                recordOutcome('ledger_write', false);
              }
              throw e;
            }
          },
        );
      },
    );
}
