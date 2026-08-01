/**
 * §6.7 — Redis is never load-bearing here, so no caller may ever HANG on it. node-redis's
 * default reconnect strategy retries forever, which turns a dead endpoint into an unresolved
 * connect() promise; this wraps it in a hard timeout plus a short-circuit window so a Redis
 * outage costs each caller at most one bounded attempt every few seconds.
 */
import { redis } from '@app/config';
import { log } from '@app/core';

const CONNECT_TIMEOUT_MS = 800;
const RETRY_WINDOW_MS = 2_000;
let lastFailureAt = 0;

export async function hotRedis(): Promise<ReturnType<typeof redis>> {
  const r = redis();
  if (r.isOpen) return r;
  if (Date.now() - lastFailureAt < RETRY_WINDOW_MS) {
    throw new Error('redis recently unavailable; not retrying yet');
  }
  try {
    await Promise.race([
      r.connect(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('redis connect timed out')), CONNECT_TIMEOUT_MS).unref(),
      ),
    ]);
    return r;
  } catch (e) {
    lastFailureAt = Date.now();
    // Stop the background reconnect loop; the next attempt builds on a clean socket.
    r.disconnect().catch(() => undefined);
    log.warn({ err: e }, 'redis unavailable');
    throw e;
  }
}
