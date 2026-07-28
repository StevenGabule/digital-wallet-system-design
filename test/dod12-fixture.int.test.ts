import { Money, newId } from '@app/core';
import { withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { type Principal, requireAuth, requireScopes } from '@app/auth';
import { idempotent } from '@app/idempotency';
import {
  authHeader,
  idempotencyHeader,
  useTestDynamoTable,
  useTestSchema,
  useTestServer,
} from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { describe, expect, it } from 'vitest';

/**
 * Discharges spec §10 DoD 12, per §12.18: "a concrete fixture test that imports the five
 * primitives and registers a route through `buildServer`".
 *
 * IT LIVES AT THE REPO ROOT ON PURPOSE. Outside `packages/` and `services/`, it can only
 * reach the five primitives through their published package surfaces — exactly what a
 * downstream split (02+) sees. If this file ever needs an edit to a package's or service's
 * `src` tree to keep passing, DoD 12 has been broken and the fix belongs in that package,
 * not here. Its only concessions are two root-config lines (the vitest integration include
 * and the root tsconfig include), which are not package edits.
 *
 * Deliberately ONE happy-path request: sections 06–09 already prove these behaviors
 * exhaustively. What is unproven anywhere else, and proven here, is that they COMPOSE from
 * outside.
 */

/** `txn`, not `usr`: the aggregate of a `transfer.completed` event is the transfer. This
 * file is the exemplar downstream splits will copy, so the modelling has to be right. */
const AGGREGATE = newId('txn');

/** Shaped like a downstream money-moving endpoint, with §5.3's chain and nothing extra. */
const routes: FastifyPluginAsync = async (fastify) => {
  fastify.post(
    '/downstream/transfer',
    { preHandler: [requireScopes('wallet:write'), idempotent()] },
    async (request) => {
      const principal: Principal = requireAuth(request);
      const { amountMinor } = request.body as { amountMinor: number };

      // Money is the only money representation — parse at the boundary, never touch the raw
      // number again (DoD 3).
      const amount = Money.parse(amountMinor);
      const fee = Money.percentOfBps(amount, 250);
      const net = Money.sub(amount, fee);

      await withTransaction(async (tx) => {
        await enqueueEvent(tx, {
          type: 'transfer.completed',
          aggregateId: AGGREGATE,
          payload: { userId: principal.userId, amountMinor: amount, feeMinor: fee, netMinor: net },
        });
      });

      return { userId: principal.userId, netMinor: net, netFormatted: Money.format(net) };
    },
  );
};

describe('DoD 12: a downstream split composes the five primitives without editing 01', () => {
  const db = useTestSchema();
  useTestDynamoTable();
  const server = useTestServer(routes);

  it('accepts an authed, idempotent request and lands the outbox row', async () => {
    // ONE key, sent twice. The retry is not padding: `idempotencyOnSend` swallows every
    // completion failure by design, so a totally broken `store.complete()` is invisible to a
    // single request. Replay-on-retry is the composition claim; section 09 already proved
    // the behaviors.
    const headers = {
      'content-type': 'application/json',
      ...authHeader(),
      ...idempotencyHeader(),
    };
    const send = (): Promise<Response> =>
      fetch(`${server.url}/downstream/transfer`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ amountMinor: 10_000 }),
      });

    const response = await send();

    expect(response.status).toBe(200);
    const body = (await response.json()) as { userId: string; netMinor: number };
    // 10000 - 2.50% = 9750. Asserting the number, not just the 2xx: a route that returns a
    // 200 with wrong arithmetic would otherwise pass this fixture.
    expect(body.netMinor).toBe(9750);
    expect(body.userId).toMatch(/^usr_/);

    // Read through the suite's own pool, not the handler's — this is the durable side effect
    // the whole outbox pattern exists for, and it must be visible after commit.
    const { rows } = await db.pool.query<{
      type: string;
      correlation_id: string;
      payload: { netMinor: number; feeMinor: number };
    }>('SELECT type, correlation_id, payload FROM outbox_events WHERE aggregate_id = $1', [
      AGGREGATE,
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.type).toBe('transfer.completed');
    // The Money-through-jsonb round trip: branded Money values must survive as plain
    // integer cents, not as a serialized wrapper object.
    expect(rows[0]?.payload).toMatchObject({ netMinor: 9750, feeMinor: 250 });
    // enqueueEvent reads the ambient RequestContext; a non-empty value proves the context
    // propagated from buildServer's request-context plugin into the transaction.
    expect(rows[0]?.correlation_id.length).toBeGreaterThan(0);

    const replay = await send();
    expect(replay.status).toBe(200);
    expect(replay.headers.get('idempotent-replay')).toBe('true');
    expect(await replay.json()).toEqual(body);

    // STILL one row. The replay must not re-run the handler — this is the assertion that
    // makes `idempotent()` load-bearing here rather than merely imported.
    const after = await db.pool.query(
      'SELECT count(*)::text AS n FROM outbox_events WHERE aggregate_id = $1',
      [AGGREGATE],
    );
    expect(after.rows[0]?.n).toBe('1');
  });
});
