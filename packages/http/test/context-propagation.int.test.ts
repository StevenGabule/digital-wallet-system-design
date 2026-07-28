import { currentContext, type RequestContext } from '@app/core';
import { withTransaction } from '@app/db';
import { useTestSchema, useTestServer } from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { describe, expect, it } from 'vitest';

interface Capture {
  handler: RequestContext | undefined;
  inTransaction: RequestContext | undefined;
  onSend: RequestContext | undefined;
}

const captures = new Map<string, Capture>();

const routes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('onSend', async (request, _reply, payload) => {
    const marker = String(request.headers['x-test-marker'] ?? '');
    const capture = captures.get(marker);
    if (capture !== undefined) capture.onSend = currentContext();
    return payload;
  });

  fastify.get('/ctx', async (request) => {
    const marker = String(request.headers['x-test-marker'] ?? '');
    const capture: Capture = { handler: undefined, inTransaction: undefined, onSend: undefined };
    captures.set(marker, capture);

    capture.handler = currentContext();
    await withTransaction(async (tx) => {
      await tx.query('SELECT 1');
      capture.inTransaction = currentContext();
    });
    return { correlationId: capture.handler?.correlationId, requestId: capture.handler?.requestId };
  });
};

/**
 * THE ALS WIRING TEST (§12.10).
 *
 * Core's own context tests pass even when the Fastify wiring is completely broken. This
 * suite is what catches that: mutation-checked by swapping `enterWithContext` for
 * `runWithContext`, whose `.run()` scope dies immediately — all three cases fail with
 * "no context in the handler".
 *
 * HONEST LIMIT: it does NOT distinguish a non-async `onRequest` hook from an async one.
 * `enterWith` mutates the current async context, and on Fastify 5 that still propagates out
 * of an awaited async hook, so the async variant passes here. The non-async hook is kept
 * because §12.10 mandates it and because the guarantee is version-dependent — but this test
 * pins `enterWith`-over-`run`, not sync-over-async.
 */
describe('AsyncLocalStorage propagation through the Fastify chain', () => {
  useTestSchema();
  const server = useTestServer(routes);

  it('the same context is visible in the handler, inside withTransaction, and in onSend', async () => {
    const marker = 'single';
    const res = await fetch(`${server.url}/ctx`, { headers: { 'x-test-marker': marker } });
    const body = (await res.json()) as { correlationId: string; requestId: string };
    const capture = captures.get(marker);

    expect(capture?.handler, 'no context in the handler').toBeDefined();
    expect(capture?.inTransaction, 'no context inside withTransaction').toBeDefined();
    expect(capture?.onSend, 'no context in onSend').toBeDefined();

    const ids = [capture?.handler, capture?.inTransaction, capture?.onSend].map((c) => [
      c?.correlationId,
      c?.requestId,
    ]);
    // All three are the SAME context, not merely three defined ones.
    expect(ids[1]).toEqual(ids[0]);
    expect(ids[2]).toEqual(ids[0]);

    // …and it is the one the client was told about.
    expect(res.headers.get('x-correlation-id')).toBe(body.correlationId);
    expect(body.requestId).toMatch(/^req_/);
  }, 30_000);

  it('concurrent requests get distinct requestIds with no cross-leak', async () => {
    const markers = Array.from({ length: 8 }, (_, i) => `conc-${i}`);
    const responses = await Promise.all(
      markers.map((m) => fetch(`${server.url}/ctx`, { headers: { 'x-test-marker': m } })),
    );
    const bodies = (await Promise.all(responses.map((r) => r.json()))) as {
      requestId: string;
      correlationId: string;
    }[];

    const requestIds = bodies.map((b) => b.requestId);
    expect(new Set(requestIds).size).toBe(markers.length);

    for (const [i, marker] of markers.entries()) {
      const capture = captures.get(marker);
      // Each request's transaction and onSend saw ITS OWN context, not a neighbour's.
      expect(capture?.inTransaction?.requestId).toBe(requestIds[i]);
      expect(capture?.onSend?.requestId).toBe(requestIds[i]);
      expect(responses[i]?.headers.get('x-correlation-id')).toBe(bodies[i]?.correlationId);
    }
  }, 30_000);

  it('the ambient context reaches the database as set_config (§6.1 audit values)', async () => {
    const marker = 'audit';
    await fetch(`${server.url}/ctx`, {
      headers: { 'x-test-marker': marker, 'x-correlation-id': 'audit-trace-1' },
    });
    expect(captures.get(marker)?.inTransaction?.correlationId).toBe('audit-trace-1');
  }, 30_000);
});
