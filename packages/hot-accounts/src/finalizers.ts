/**
 * Plan D6 — data-declared in-transaction work for a posting kind, registered at a
 * composition root (the same move 13 mandates for instrumentation). `@app/hot-accounts`
 * imports nothing from the splits that register here; the consumer dispatches on the stored
 * `posting.kind` alone, so no closure ever crosses a process boundary.
 */
import type { Tx } from '@app/db';
import type { StoredPosting } from './types.ts';

export interface FinalizerArgs {
  kind: string;
  refId: string;
  transactionId: string | null;
  posting: StoredPosting;
  outcome: 'posted' | 'failed';
  failureCode?: string;
}

export type PostingFinalizer = (tx: Tx, args: FinalizerArgs) => Promise<void>;

const registry = new Map<string, PostingFinalizer>();

export function registerPostingFinalizer(kind: string, fn: PostingFinalizer): void {
  registry.set(kind, fn);
}

export function hasFinalizer(kind: string): boolean {
  return registry.has(kind);
}

/** 'generic' and 'drain_marker' need no finalizer; any other kind without one is a wiring
 *  error the consumer treats as indeterminate (redeliver — a redeploy can still fix it). */
export async function runFinalizer(tx: Tx, args: FinalizerArgs): Promise<void> {
  const fn = registry.get(args.kind);
  if (fn !== undefined) await fn(tx, args);
}
