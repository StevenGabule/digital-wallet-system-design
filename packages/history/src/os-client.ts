/**
 * Split 09 (plan D5) — the OpenSearch client is fetch. The REST API is JSON over HTTP; a
 * client library would add a dependency tree to wrap what the platform already does. The
 * §8.1 circuit breaker lives here: open after 5 consecutive failures or a 2 s timeout,
 * half-open after 10 s, and while open the API stops issuing queries instead of queueing
 * them behind a dead socket.
 */
import { AppError, log } from '@app/core';
import { getConfig } from '@app/config';

const TIMEOUT_MS = 2_000;
const OPEN_AFTER_FAILURES = 5;
const HALF_OPEN_AFTER_MS = 10_000;

export class HistoryUnavailableError extends AppError {
  constructor() {
    super({ code: 'history_unavailable', httpStatus: 503, message: 'history search is temporarily unavailable' });
  }
}

let consecutiveFailures = 0;
let openedAt: number | null = null;

export function breakerOpen(): boolean {
  if (openedAt === null) return false;
  if (Date.now() - openedAt >= HALF_OPEN_AFTER_MS) return false; // half-open: let one through
  return true;
}

function recordSuccess(): void {
  consecutiveFailures = 0;
  openedAt = null;
}

function recordFailure(): void {
  consecutiveFailures += 1;
  if (consecutiveFailures >= OPEN_AFTER_FAILURES && openedAt === null) {
    openedAt = Date.now();
    log.warn({ consecutiveFailures }, 'opensearch circuit breaker opened');
  } else if (openedAt !== null) {
    openedAt = Date.now(); // a failed half-open probe re-opens the window
  }
}

/** Test hook: reset the breaker between cases. */
export function resetBreaker(): void {
  consecutiveFailures = 0;
  openedAt = null;
}

export interface OsResponse {
  readonly status: number;
  readonly json: Record<string, unknown>;
}

export async function osRequest(
  method: 'GET' | 'PUT' | 'POST' | 'DELETE' | 'HEAD',
  path: string,
  body?: unknown,
): Promise<OsResponse> {
  if (breakerOpen()) throw new HistoryUnavailableError();
  const url = `${getConfig().openSearchUrl}${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(body !== undefined
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    });
  } catch (e) {
    recordFailure();
    throw new HistoryUnavailableError();
  }
  recordSuccess(); // the SOCKET answered; HTTP-level errors are the caller's to interpret
  const text = await res.text();
  return { status: res.status, json: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

/** The bulk API wants NDJSON, not JSON. `refresh: false` — the 1 s interval owns visibility. */
export async function osBulkNdjson(lines: readonly string[]): Promise<OsResponse> {
  if (breakerOpen()) throw new HistoryUnavailableError();
  const url = `${getConfig().openSearchUrl}/_bulk`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS * 5), // bulk is allowed to be slower than a query
      headers: { 'content-type': 'application/x-ndjson' },
      body: `${lines.join('\n')}\n`,
    });
  } catch {
    recordFailure();
    throw new HistoryUnavailableError();
  }
  recordSuccess();
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text) as Record<string, unknown> };
}
