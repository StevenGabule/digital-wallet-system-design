/** §9.6 — the inbound edge: signature before ANY touch, dedupe as a PK, the rank lattice. */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { getConfig } from '@app/config';
import { newId, runWithContext } from '@app/core';
import { useTestDynamoTable, useTestSchema, useTestServer } from '@app/test-support';
import { allowAllRiskGate } from '@app/ledger';
import { signRailWebhook } from '@app/rails';
import { makeSimControl } from '@app/rails/control';
import { moneyMovementRoutes } from '../src/routes.ts';
import { applyWebhookEvent } from '../src/webhooks.ts';
import { railId } from '../../rails/src/ids.ts';

const db = useTestSchema();
useTestDynamoTable();
const sim = makeSimControl();
const server = useTestServer(moneyMovementRoutes({ riskGate: allowAllRiskGate, clock: sim.clock }));

beforeEach(async () => {
  await sim.resetAll();
});

async function tableCounts(): Promise<string> {
  const { rows } = await db.pool.query<{ c: string }>(
    `SELECT (SELECT count(*) FROM ledger_entries) || '/' ||
            (SELECT count(*) FROM money_sagas) || '/' ||
            (SELECT count(*) FROM webhook_events) AS c`,
  );
  return rows[0]?.c ?? '';
}

async function send(
  body: string,
  signature: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${server.url}/webhooks/ach-settlement`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rail-signature': signature },
    body,
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function signed(body: string): Promise<string> {
  const t = Math.floor((await sim.clock.now()).getTime() / 1000);
  return signRailWebhook(body, t, getConfig().rails.webhookSecret);
}

function event(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    eventId: `evt_${newId('evt').slice(4)}`,
    eventType: 'ach.settled',
    railOpId: `rop_unmatched_${Math.floor(Math.random() * 1e6)}`,
    amountCents: 1_000,
    ...overrides,
  });
}

describe('the receive path (§6.6)', () => {
  it('rejects an unsigned webhook with 401 and touches NO table', async () => {
    const before = await tableCounts();
    const res = await send(event(), 't=1,v1=' + '0'.repeat(64));
    expect(res.status).toBe(401);
    expect(await tableCounts()).toBe(before);
  });

  it('rejects a tampered body (valid signature over different bytes) with 401', async () => {
    const body = event();
    const signature = await signed(body);
    const res = await send('{"tampered":true}', signature);
    expect(res.status).toBe(401);
  });

  it('rejects a replay outside the 300 s skew window with 401', async () => {
    const body = event();
    const t = Math.floor((await sim.clock.now()).getTime() / 1000) - 301;
    const res = await send(body, signRailWebhook(body, t, getConfig().rails.webhookSecret));
    expect(res.status).toBe(401);
    expect((res.json.error as { code: string }).code).toBe('signature_timestamp_skew');
  });

  it('verifies RAW bytes: reordered keys and odd whitespace still verify', async () => {
    const body = `{ "railOpId":"rop_x1",  "eventType":"ach.settled","eventId":"evt_raw_${Math.random().toString(36).slice(2)}", "amountCents": 5 }`;
    const res = await send(body, await signed(body));
    expect(res.status).toBe(200); // parked later as unknown_reference — but VERIFIED
  });

  it('dedupes on the provider event ID across two HTTP requests; a PAN-shaped payload is rejected unstored', async () => {
    const body = event();
    const signature = await signed(body);
    const first = await send(body, signature);
    expect(first.json).toMatchObject({ received: true, duplicate: false });
    // Apply it (parks as unknown_reference), then the SAME event again → duplicate.
    const eventId = (JSON.parse(body) as { eventId: string }).eventId;
    await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
      applyWebhookEvent('ach', eventId),
    );
    const second = await send(body, signature);
    expect(second.json).toMatchObject({ received: true, duplicate: true });

    const before = await tableCounts();
    const pan = event({ memo: 'card 4111111111111111' });
    const res = await send(pan, await signed(pan));
    expect(res.status).toBe(422);
    expect((res.json.error as { code: string }).code).toBe('pan_shaped_content');
    expect(await tableCounts()).toBe(before); // nothing written
  });

  it('parks an unknown rail_reference as 200-received; the row is the finance-ops queue', async () => {
    const body = event();
    const res = await send(body, await signed(body));
    expect(res.status).toBe(200);
    const eventId = (JSON.parse(body) as { eventId: string }).eventId;
    await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
      applyWebhookEvent('ach', eventId),
    );
    const { rows } = await db.pool.query(
      `SELECT status, ignore_reason FROM webhook_events WHERE provider_event_id = $1`,
      [eventId],
    );
    expect(rows[0]).toMatchObject({ status: 'parked', ignore_reason: 'unknown_reference' });
  });

  it('never stores the raw body: no webhook_events column can hold it', async () => {
    const { rows } = await db.pool.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'webhook_events'`,
    );
    // §6.7: sha + header + allow-listed parsed fields; no jsonb/unbounded body column.
    expect(rows.some((r) => r.data_type === 'jsonb')).toBe(false);
    expect(rows.map((r) => r.column_name)).not.toContain('raw_body');
    expect(rows.map((r) => r.column_name)).toContain('body_sha256');
  });

  it('a stale-rank settled AFTER a returned is ignored and recorded — a rail contradicting itself', async () => {
    // Seed a saga already returned (rank 30) with a rail_reference to correlate on.
    const sagaId = newId('sag');
    const ref = `rop_${railId('rop').slice(4)}`;
    await db.pool.query(
      `INSERT INTO money_sagas (id, kind, status, rail, initiator_id, source_account_id,
         destination_account_id, funding_source_id, amount_cents, ref_id, txn_id,
         rail_idempotency_key, rail_reference, rail_outcome_rank, rail_return_code, terminal_at)
       VALUES ($1, 'topup', 'returned', 'bank', 'usr_x', 'acc_funding_clearing_usd', 'acc_w',
               'fs_x', 1000, $2, $3, $4, $5, 30, 'R01', now())`,
      [sagaId, newId('ref'), newId('txn'), `${sagaId}:submit_rail`, ref],
    );
    const body = event({ railOpId: ref, eventType: 'ach.settled' });
    const res = await send(body, await signed(body));
    expect(res.status).toBe(200);
    const eventId = (JSON.parse(body) as { eventId: string }).eventId;
    await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
      applyWebhookEvent('ach', eventId),
    );
    const { rows } = await db.pool.query(
      `SELECT status, ignore_reason FROM webhook_events WHERE provider_event_id = $1`,
      [eventId],
    );
    // Terminal saga → parked (T19); the contradiction lives in the queue, never silently dropped.
    expect(rows[0]).toMatchObject({ status: 'parked', ignore_reason: 'saga_terminal' });
  });

  it('two concurrent deliveries of one webhook: the PK arbitrates, exactly one insert', async () => {
    const body = event();
    const signature = await signed(body);
    const results = await Promise.all([send(body, signature), send(body, signature)]);
    const kinds = results.map((r) =>
      r.status === 200 && r.json.duplicate === false
        ? 'accepted'
        : r.status === 409
          ? 'in_flight'
          : 'duplicate',
    );
    expect(kinds.filter((k) => k === 'accepted')).toHaveLength(1);
    const eventId = (JSON.parse(body) as { eventId: string }).eventId;
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM webhook_events WHERE provider_event_id = $1`,
      [eventId],
    );
    expect(rows[0]).toMatchObject({ n: 1 });
  });
});
