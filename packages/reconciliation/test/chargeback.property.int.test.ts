/**
 * Split 16 §9.1 — seeded: card traffic through 14's driver, random cardholder disputes, filings
 * (with declines, outages, a crash after the network accepted, four-eyes approvals, rejections and
 * expiries), refunds after filing, representments (full, partial, over the claim, late, duplicate),
 * the ticks, then 15's reports with random drops and redeliveries. Afterwards every §9.1 invariant
 * must hold, whatever landed where. Seeded, so a failure replays from the seed.
 */
import {
  approveChargeback,
  type ChargebackScript,
  IssuingNetworkDriver,
  rejectChargeback,
  renderIssuerSettlementReport,
  requestChargeback,
  SimulatedCardIssuingProcessor,
  sweepChargebacks,
} from '@app/cards';
import { ensureChartOfAccounts, findDrift, wholeLedgerSum } from '@app/ledger';
import { ensureSettlementBucket } from '@app/rails';
import { sweepDisputeDeadlines } from '@app/support-ops';
import { useTestSchema } from '@app/test-support';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  agent,
  cardholderDispute,
  purchase as cardPurchase,
  refund as cardRefund,
  type Purchase,
} from '../../cards/test/chargeback-helpers.ts';
import { type Cardholder, cardholder, deliver, issued, withCtx } from '../../cards/test/helpers.ts';
import { balance, CARD_SETTLEMENT, ingestReport, lineFor, type Movement } from './card-helpers.ts';

const SEED = 0x16_cb_5e;
const FOUR_EYES = 50_000; // SUPPORT_FOUR_EYES_THRESHOLD_CENTS default
const DAY = 86_400_000;

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

const db = useTestSchema();
const network = new IssuingNetworkDriver();

beforeAll(async () => {
  await ensureSettlementBucket();
  await ensureChartOfAccounts(db.pool);
});

const num = async (sql: string, params: unknown[] = []): Promise<number> => {
  const { rows } = await db.pool.query<{ n: string | null }>(sql, params);
  return Number(rows[0]?.n ?? 0);
};

interface Capture extends Purchase {
  holder: Cardholder;
  token: string;
  linkedRefundsCents: number;
}

const codeOf = (e: unknown): string => (e as { code?: string }).code ?? String(e);

describe('§9.1 chargeback invariants under random traffic', () => {
  it('every invariant holds after disputes, filings, representments, ticks and reports', { timeout: 300_000 }, async () => {
    const rng = makeRng(SEED);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)] as T;
    const amount = (): number => 100 + Math.floor(rng() * 90_000);
    const deps = { processor: new SimulatedCardIssuingProcessor() };
    const tally: Record<string, number> = {};
    const seen = (k: string): void => {
      tally[k] = (tally[k] ?? 0) + 1;
    };

    // ── card traffic ─────────────────────────────────────────────────────────────────────
    // Two well-funded holders authorize; a thin one force-captures into suspense-fronted shortfalls.
    const rich: Array<{ holder: Cardholder; token: string }> = [];
    for (let i = 0; i < 2; i += 1) {
      const holder = await cardholder(db, 5_000_000);
      rich.push({ holder, token: (await issued(db, holder)).token });
      // 14's default daily limit (500,000) would decline the run's later purchases.
      await db.pool.query(`UPDATE cards SET daily_limit_cents = 2000000 WHERE user_id = $1`, [holder.userId]);
    }
    const thinHolder = await cardholder(db, 3_000);
    const thin = { holder: thinHolder, token: (await issued(db, thinHolder)).token };

    const captures: Capture[] = [];
    for (let i = 0; i < 24; i += 1) {
      const forced = rng() < 0.3;
      const who = forced && rng() < 0.6 ? thin : pick(rich);
      const p = await cardPurchase(db, who.token, amount(), forced ? { forced: true } : {});
      captures.push({ ...p, holder: who.holder, token: who.token, linkedRefundsCents: 0 });
    }
    // Linked refunds before any dispute: they lower the default amount and the cap.
    for (const c of captures) {
      if (c.networkAuthId === null || rng() > 0.25) continue;
      const r = Math.max(1, Math.floor(c.amountCents * 0.3 * rng()));
      await cardRefund(c.token, r, { networkAuthId: c.networkAuthId });
      c.linkedRefundsCents += r;
      seen('refund_before');
    }

    // ── disputes and filings ─────────────────────────────────────────────────────────────
    const script = (): ChargebackScript => {
      const r = rng();
      if (r < 0.15) return { outcome: 'decline', declineReason: 'outside_network_rules' };
      if (r < 0.3) return { outcome: 'unavailable' };
      if (r < 0.4) return { outcome: 'accept_then_timeout' };
      return { outcome: 'accept' };
    };
    const FOUR_EYES_FATES = ['approve', 'reject', 'approve', 'leave'] as const;
    let fourEyesSeen = Math.floor(rng() * FOUR_EYES_FATES.length);
    /** One request (and its approval when four-eyes applies); every refusal is an expected one. */
    const attempt = async (c: Capture, disputeId: string): Promise<'filed' | 'declined' | 'waiting' | 'other'> => {
      const chargeable = c.amountCents - c.linkedRefundsCents;
      const partial = rng() < 0.35;
      const amountCents = partial ? Math.max(1, Math.floor(chargeable * (0.2 + 0.7 * rng()))) : chargeable;
      const s = script();
      const fourEyes = amountCents >= FOUR_EYES;
      if (!fourEyes) deps.processor.scriptChargebacks(s);
      try {
        const cb = await withCtx(() =>
          requestChargeback(agent(), disputeId, { reason: 'fraud', ...(partial ? { amountCents } : {}) }, deps),
        );
        if (!fourEyes) return cb.status === 'filed' ? 'filed' : 'other';
        // Four-eyes fates cycle, so every one of them runs whatever the amounts drew.
        const fate = FOUR_EYES_FATES[(fourEyesSeen += 1) % FOUR_EYES_FATES.length];
        if (fate === 'reject') {
          await withCtx(() => rejectChargeback(agent(), cb.id, 'not enough evidence'));
          seen('rejected');
          return 'other';
        }
        if (fate === 'leave') {
          seen('left_pending');
          return 'waiting'; // the tick expires it
        }
        deps.processor.scriptChargebacks(s);
        seen('approved'); // a second agent signs; the filing may still be declined or wait for the tick
        const approved = await withCtx(() => approveChargeback(agent(), cb.id, deps));
        return approved.status === 'filed' ? 'filed' : 'other';
      } catch (e) {
        const code = codeOf(e);
        expect(['chargeback_declined', 'card_processor_unavailable'], `seed ${SEED}: ${code}`).toContain(code);
        seen(code);
        return code === 'chargeback_declined' ? 'declined' : 'other';
      }
    };

    const disputed: Array<{ c: Capture; disputeId: string }> = [];
    for (const c of captures) {
      if (rng() > 0.75) continue;
      const dispute = await cardholderDispute(c.holder, c.refId);
      disputed.push({ c, disputeId: dispute.id });
      const first = await attempt(c, dispute.id);
      // After a decline the dispute stays under review, and a new request may file.
      if (first === 'declined' && rng() < 0.6) await attempt(c, dispute.id);
    }

    // ── the tick: expire pending past their window, re-drive every approved row ─────────
    const tick = await withCtx(() => sweepChargebacks(new Date(Date.now() + 30 * DAY), deps));
    seen(`redriven:${tick.redriven}`);
    // 7. An approved chargeback never survives a completed tick while the processor is up.
    expect(await num(`SELECT count(*)::text AS n FROM card_chargebacks WHERE status = 'approved'`), `seed ${SEED}`).toBe(0);

    // ── refunds after filing, a frozen wallet, representments ───────────────────────────
    const { rows: filed } = await db.pool.query<{
      id: string; network_case_id: string; amount_cents: string; capture_txn_id: string;
    }>(
      `SELECT id, network_case_id, amount_cents::text AS amount_cents, capture_txn_id
         FROM card_chargebacks WHERE status = 'filed' ORDER BY id`,
    );
    expect(filed.length, `seed ${SEED}: vacuity`).toBeGreaterThan(5);
    const byCapture = new Map(captures.map((c) => [c.captureId, c]));
    for (const f of filed) {
      const c = byCapture.get(f.capture_txn_id) as Capture;
      if (c.networkAuthId !== null && rng() < 0.45) {
        const r = Math.max(1, Math.floor(c.amountCents * 0.1));
        await cardRefund(c.token, r, { networkAuthId: c.networkAuthId });
        seen('refund_after_filing');
      }
    }
    await db.pool.query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [pick(rich).holder.walletId]);

    const late: typeof filed = [];
    // The merchant's answers cycle over the filings (amounts stay random), so each shape runs.
    const ANSWERS = ['full', 'partial', 'over', 'late', 'none'] as const;
    const offset = Math.floor(rng() * ANSWERS.length);
    for (const [i, f] of filed.entries()) {
      const c = byCapture.get(f.capture_txn_id) as Capture;
      const a = Number(f.amount_cents);
      const answer = ANSWERS[(i + offset) % ANSWERS.length];
      const represent = async (amountCents: number): Promise<void> => {
        const signed = await network.representChargeback(c.token, {
          networkCaseId: f.network_case_id,
          disputedNetworkTxnId: c.networkTxnId,
          amountCents,
        });
        await deliver(signed);
        if (rng() < 0.3) {
          await deliver(signed); // the same event again
          seen('duplicate_event');
        }
        if (rng() < 0.4) {
          // The same representment under a new event id.
          await deliver(
            await network.representChargeback(c.token, {
              networkCaseId: f.network_case_id,
              disputedNetworkTxnId: c.networkTxnId,
              amountCents,
              networkTxnId: signed.message.networkTxnId,
            }),
          );
          seen('duplicate_network_id');
        }
      };
      if (answer === 'full') {
        await represent(a);
        seen('full');
      } else if (answer === 'partial' && a > 1) {
        await represent(1 + Math.floor((a - 1) * rng()));
        seen('partial');
      } else if (answer === 'over') {
        await represent(a + 1 + Math.floor(rng() * 500));
        seen('over');
      } else if (answer === 'late') {
        late.push(f);
      } // else: the merchant never answers
    }

    // The representment window closes on every unanswered filing; then the late ones arrive.
    const swept = await withCtx(() => sweepDisputeDeadlines(new Date(Date.now() + 40 * DAY)));
    expect(swept.expired, `seed ${SEED}`).toBeGreaterThan(0);
    for (const f of late) {
      const c = byCapture.get(f.capture_txn_id) as Capture;
      await deliver(
        await network.representChargeback(c.token, {
          networkCaseId: f.network_case_id,
          disputedNetworkTxnId: c.networkTxnId,
          amountCents: Math.max(1, Math.floor(Number(f.amount_cents) * rng())),
        }),
      );
      seen('late');
    }

    // ── 15's reports over every movement, with drops and redeliveries ──────────────────
    const { rows: all } = await db.pool.query<{ id: string; network_txn_id: string; kind: Movement['kind']; amount_cents: string }>(
      `SELECT id, network_txn_id, kind, amount_cents::text AS amount_cents FROM card_transactions ORDER BY created_at, id`,
    );
    const movements: Movement[] = all.map((m) => ({
      cardTxnId: m.id,
      networkTxnId: m.network_txn_id,
      kind: m.kind,
      amountCents: Number(m.amount_cents),
    }));
    expect(movements.some((m) => m.kind === 'chargeback') && movements.some((m) => m.kind === 'representment')).toBe(true);
    const sent: Buffer[] = [];
    let unreported = [...movements];
    for (let day = 0; day < 3; day += 1) {
      const businessDate = `2026-12-${String(20 + day).padStart(2, '0')}`;
      const today = unreported.filter(() => rng() < 0.5 || day === 2);
      unreported = unreported.filter((m) => !today.includes(m));
      const lines = today.filter(() => rng() > 0.1).map((m) => lineFor(m)); // ~10% never reported
      if (lines.length === 0) continue;
      const bytes = renderIssuerSettlementReport(businessDate, lines);
      sent.push(bytes);
      expect((await ingestReport(lines, { bytes })).outcome, `seed ${SEED} day ${day}`).toBe('completed');
    }
    // DoD 6: every file paid out exactly its declared net (each line here is a first delivery).
    const { rows: files } = await db.pool.query<{ id: string; declared: string }>(
      `SELECT id, declared_total_cents::text AS declared FROM recon_files WHERE rail = 'card_issuing' AND state = 'completed'`,
    );
    expect(files).toHaveLength(sent.length);
    for (const f of files) {
      const cash = await num(
        `SELECT COALESCE(sum(CASE WHEN e.direction = 'credit' THEN e.amount_cents ELSE -e.amount_cents END), 0)::text AS n
           FROM ledger_entries e JOIN recon_postings p ON p.ref_id = e.ref_id
          WHERE p.file_id = $1 AND e.account_id = 'acc_payout_clearing_usd'`,
        [f.id],
      );
      expect(cash, `seed ${SEED} file ${f.id}`).toBe(Number(f.declared));
    }
    const entries = await num(`SELECT count(*)::text AS n FROM ledger_entries`);
    for (const bytes of sent) {
      expect(await ingestReport([], { bytes }), `seed ${SEED}`).toMatchObject({ outcome: 'no_op', postingsMade: 0 });
    }
    expect(await num(`SELECT count(*)::text AS n FROM ledger_entries`)).toBe(entries);

    // ── invariants ───────────────────────────────────────────────────────────────────────
    // 1. The ledger sums to zero, every account re-sums, no wallet is negative.
    expect(await wholeLedgerSum(), `seed ${SEED}`).toBe(0n);
    expect(await findDrift(), `seed ${SEED}`).toEqual([]);
    expect(await num(`SELECT count(*)::text AS n FROM accounts WHERE kind = 'user_wallet' AND balance_cents < 0`)).toBe(0);

    // 2. card_settlement = captures + representments − refunds − chargebacks, over the unsettled.
    expect(await balance(db, CARD_SETTLEMENT), `seed ${SEED}`).toBe(
      await num(
        `SELECT COALESCE(sum(CASE WHEN t.kind IN ('refund', 'chargeback') THEN -t.amount_cents ELSE t.amount_cents END), 0)::text AS n
           FROM card_transactions t
          WHERE NOT EXISTS (SELECT 1 FROM card_settlement_matches m WHERE m.card_txn_id = t.id)`,
      ),
    );
    expect(await num(`SELECT count(*)::text AS n FROM card_settlement_matches m JOIN card_transactions t ON t.id = m.card_txn_id
                       WHERE t.kind IN ('chargeback', 'representment')`)).toBeGreaterThan(0); // vacuity

    // 3. At most one live chargeback per capture; amount ≤ the request's chargeable ≤ the capture;
    //    the linked refunds = the request's refundedCents + every refund_after_filing naming it.
    const LIVE = `('pending_approval', 'approved', 'filed', 'represented')`;
    expect(await num(`SELECT count(*)::text AS n FROM (SELECT capture_txn_id FROM card_chargebacks
                       WHERE status IN ${LIVE} GROUP BY capture_txn_id HAVING count(*) > 1) x`)).toBe(0);
    expect(
      await num(
        `SELECT count(*)::text AS n
           FROM card_chargebacks c
           JOIN card_transactions cap ON cap.id = c.capture_txn_id
           JOIN audit.support_actions a ON a.action = 'card_chargeback.request' AND a.subject_id = c.id
          WHERE NOT (c.amount_cents <= (a.after_json->>'chargeableCents')::bigint
                     AND (a.after_json->>'chargeableCents')::bigint <= cap.amount_cents)`,
      ),
      `seed ${SEED}`,
    ).toBe(0);
    expect(
      await num(`SELECT count(*)::text AS n FROM card_chargebacks c
                  WHERE NOT EXISTS (SELECT 1 FROM audit.support_actions a
                                     WHERE a.action = 'card_chargeback.request' AND a.subject_id = c.id)`),
    ).toBe(0);
    expect(
      await num(
        `SELECT count(*)::text AS n
           FROM card_chargebacks c
           JOIN card_transactions cap ON cap.id = c.capture_txn_id
           JOIN audit.support_actions a ON a.action = 'card_chargeback.request' AND a.subject_id = c.id
          WHERE c.status IN ${LIVE}
            AND (SELECT COALESCE(sum(r.amount_cents), 0) FROM card_transactions r
                  WHERE r.kind = 'refund' AND r.authorization_id = cap.authorization_id)
                <> (a.after_json->>'refundedCents')::bigint
                   + (SELECT COALESCE(sum((o.payload->>'amountCents')::bigint), 0) FROM outbox_events o
                       WHERE o.type = 'card.issuer_chargeback.refund_after_filing'
                         AND o.payload->>'chargebackId' = c.id)`,
      ),
      `seed ${SEED}`,
    ).toBe(0);

    // 4. filed/represented ⇔ one chargeback movement; represented ⇔ one representment movement;
    //    no other movement references a chargeback.
    expect(
      await num(
        `SELECT count(*)::text AS n FROM card_chargebacks
          WHERE (status IN ('filed', 'represented')) <> (chargeback_card_txn_id IS NOT NULL)
             OR (status = 'represented') <> (representment_card_txn_id IS NOT NULL)`,
      ),
      `seed ${SEED}`,
    ).toBe(0);
    expect(await num(`SELECT count(*)::text AS n FROM card_transactions WHERE kind = 'chargeback'`)).toBe(
      await num(`SELECT count(*)::text AS n FROM card_chargebacks WHERE chargeback_card_txn_id IS NOT NULL`),
    );
    expect(await num(`SELECT count(*)::text AS n FROM card_transactions WHERE kind = 'representment'`)).toBe(
      await num(`SELECT count(*)::text AS n FROM card_chargebacks WHERE representment_card_txn_id IS NOT NULL`),
    );

    // 5. evidence_submitted ⇒ a filed chargeback; a resolved dispute with a filing carries §6.2's
    //    resolution for its representment amount (a late one leaves the sweeper's).
    expect(
      await num(`SELECT count(*)::text AS n FROM disputes d
                  WHERE d.source = 'cardholder' AND d.status = 'evidence_submitted'
                    AND NOT EXISTS (SELECT 1 FROM card_chargebacks c WHERE c.dispute_id = d.id AND c.status = 'filed')`),
      `seed ${SEED}`,
    ).toBe(0);
    const { rows: resolved } = await db.pool.query<{
      id: string; status: string; resolution: string | null; dispute_cents: string; claimed: string;
      represented: string | null; late: boolean | null;
    }>(
      `SELECT d.id, d.status::text AS status, d.resolution::text AS resolution, d.amount_cents::text AS dispute_cents,
              c.amount_cents::text AS claimed, r.amount_cents::text AS represented,
              (SELECT (o.payload->>'late')::boolean FROM outbox_events o
                WHERE o.type = 'card.issuer_chargeback.represented' AND o.payload->>'chargebackId' = c.id) AS late
         FROM disputes d
         JOIN card_chargebacks c ON c.dispute_id = d.id AND c.status IN ('filed', 'represented')
         LEFT JOIN card_transactions r ON r.id = c.representment_card_txn_id
        WHERE d.source = 'cardholder'`,
    );
    for (const d of resolved) {
      if (d.status === 'evidence_submitted') continue; // still inside its window: checked above
      const claimed = Number(d.claimed);
      let want: [string, string] | null;
      if (d.represented !== null && d.late === false) {
        want = Number(d.represented) >= claimed ? ['won', 'network_reversed'] : ['lost', 'reversed_partial'];
      } else {
        want = ['lost', claimed >= Number(d.dispute_cents) ? 'reversed_full' : 'reversed_partial'];
      }
      expect([d.status === 'closed' ? want[0] : d.status, d.resolution], `seed ${SEED} dispute ${d.id}`).toEqual(want);
    }
    expect(resolved.some((d) => d.late === true), `seed ${SEED}: a late representment ran`).toBe(true);

    // §6.5: a representment never takes more from the wallet than its chargeback credited.
    expect(
      await num(`SELECT count(*)::text AS n FROM card_chargebacks c
                   JOIN card_transactions r ON r.id = c.representment_card_txn_id
                  WHERE r.wallet_cents > c.amount_cents`),
      `seed ${SEED}`,
    ).toBe(0);

    // 6. No executed reversal targets a card movement.
    expect(
      await num(`SELECT count(*)::text AS n FROM reversal_requests r JOIN card_transactions c ON c.ref_id = r.original_ref_id
                  WHERE r.status = 'executed'`),
    ).toBe(0);

    // The run exercised what it claims to.
    expect(tally[`redriven:0`], `seed ${SEED}: the tick re-drove something`).toBeUndefined();
    for (const k of [
      'refund_before', 'chargeback_declined', 'card_processor_unavailable', 'approved', 'rejected', 'left_pending',
      'refund_after_filing', 'full', 'partial', 'over', 'late', 'duplicate_event', 'duplicate_network_id',
    ]) {
      expect(tally[k] ?? 0, `seed ${SEED}: ${k} in ${JSON.stringify(tally)}`).toBeGreaterThan(0);
    }
  });
});
