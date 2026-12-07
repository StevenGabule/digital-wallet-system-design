/**
 * Split 15 §9.1 — seeded: real card traffic through 14, then the network's reports with random
 * drops, amount changes, kind flips, strangers, double settlements, amended re-sends, redeliveries
 * and crashes mid-file. Afterwards, every invariant must hold whatever landed where. Seeded, so a
 * failure replays from the seed.
 */
import { networkId, renderIssuerSettlementReport, simulatedInterchange, type IssuerSettlementLine } from '@app/cards';
import { ensureChartOfAccounts, findDrift, wholeLedgerSum } from '@app/ledger';
import { ensureSettlementBucket } from '@app/rails';
import { useTestSchema } from '@app/test-support';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  balance, CARD_SETTLEMENT, forceCapture, ingestReport, INTERCHANGE, lineFor, type Movement, purchase, refund,
  spender, type Spender,
} from './card-helpers.ts';

const SEED = 0x15_5e77;

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

const db = useTestSchema();

beforeAll(async () => {
  await ensureSettlementBucket();
  await ensureChartOfAccounts(db.pool);
});

const num = async (sql: string, params: unknown[] = []): Promise<number> => {
  const { rows } = await db.pool.query<{ n: string | null }>(sql, params);
  return Number(rows[0]?.n ?? 0);
};

describe('§9.1 card settlement invariants under random reports', () => {
  it('every invariant holds after six days of perturbed reports, crashes and redeliveries', { timeout: 240_000 }, async () => {
    const rng = makeRng(SEED);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)] as T;
    const amount = (): number => 100 + Math.floor(rng() * 20_000);

    // ── real card traffic ────────────────────────────────────────────────────────────────
    const spenders: Spender[] = [];
    for (let i = 0; i < 3; i += 1) spenders.push(await spender(db, 2_000_000));
    const movements: Movement[] = [];
    for (let i = 0; i < 36; i += 1) {
      const s = pick(spenders);
      const roll = rng();
      if (roll < 0.6) movements.push(await purchase(db, s, amount()));
      else if (roll < 0.8) movements.push(await forceCapture(db, s, amount()));
      else movements.push(await refund(db, s, amount()));
    }

    // ── the network's reports ────────────────────────────────────────────────────────────
    const reported: Movement[] = [];
    const sentBytes: Buffer[] = [];
    let crashes = 0;
    for (let day = 0; day < 6; day += 1) {
      const businessDate = `2026-12-${String(10 + day).padStart(2, '0')}`;
      const lines: IssuerSettlementLine[] = [];
      const ids = new Set<string>();
      const add = (l: IssuerSettlementLine): void => {
        if (ids.has(l.networkTxnId)) return; // one line per id per report, by the format
        ids.add(l.networkTxnId);
        lines.push(l);
      };
      for (const m of movements) {
        if (reported.includes(m) || rng() > 0.3) continue; // each day reports some of the rest
        reported.push(m);
        const r = rng();
        if (r < 0.1) continue; // dropped: the network never reports it
        if (r < 0.2) {
          const changed = Math.max(1, m.amountCents + (rng() < 0.5 ? -1 : 1) * (1 + Math.floor(rng() * 300)));
          add(lineFor(m, { amountCents: changed }));
        } else if (r < 0.25) {
          add(lineFor(m, { type: m.kind === 'refund' ? 'purchase' : 'refund' }));
        } else {
          add(lineFor(m));
        }
      }
      // A movement settled on an earlier day, reported again (the network settling twice).
      if (day > 0 && rng() < 0.6 && reported.length > 0) add(lineFor(pick(reported)));
      // Lines for transactions 14 never posted.
      for (let k = 0; k < 2; k += 1) {
        if (rng() < 0.5) {
          const a = amount();
          add({
            networkTxnId: networkId(rng() < 0.7 ? 'ncl' : 'nrf'), type: rng() < 0.7 ? 'purchase' : 'refund',
            amountCents: a, interchangeCents: simulatedInterchange(a), clearedAt: `${businessDate}T08:00:00Z`,
          });
        }
      }
      const bytes = renderIssuerSettlementReport(businessDate, lines);
      sentBytes.push(bytes);
      if (lines.length > 1 && rng() < 0.4) {
        // Crash after a random number of lines, then resume the same bytes.
        crashes += 1;
        const at = 1 + Math.floor(rng() * (lines.length - 1));
        await expect(ingestReport(lines, {
          bytes, faults: { afterApplyUnit: (n) => { if (n === at) throw new Error('injected crash'); } },
        })).rejects.toThrow('injected crash');
        await db.pool.query(`UPDATE recon_file_runs SET started_at = started_at - interval '10 minutes' WHERE finished_at IS NULL`);
      }
      expect((await ingestReport(lines, { bytes })).outcome, `seed ${SEED} day ${day}`).toBe('completed');
      // An amended re-send of the day: the same lines plus one more.
      if (rng() < 0.3) {
        const a = amount();
        const amended = [...lines, {
          networkTxnId: networkId('ncl'), type: 'purchase' as const, amountCents: a,
          interchangeCents: simulatedInterchange(a), clearedAt: `${businessDate}T20:00:00Z`,
        }];
        const amendedBytes = renderIssuerSettlementReport(businessDate, amended);
        sentBytes.push(amendedBytes);
        expect((await ingestReport(amended, { bytes: amendedBytes })).outcome).toBe('completed');
      }
    }
    expect(crashes, `seed ${SEED}: the run exercised crash-resume`).toBeGreaterThan(0);

    // ── invariants ───────────────────────────────────────────────────────────────────────
    // 1. 02's own: the ledger balances and every cached balance re-sums.
    expect(await wholeLedgerSum(), `seed ${SEED}`).toBe(0n);
    expect(await findDrift(), `seed ${SEED}`).toEqual([]);

    // Every line of every completed file was applied: nothing is left unmatched.
    expect(await num(`SELECT count(*)::text AS n FROM recon_records WHERE rail = 'card_issuing' AND match_state = 'unmatched'`)).toBe(0);

    // 2. Per file: the cash it posted equals the signed net of the lines it ingested first, and
    //    equals the trailer's declared net when it repeated no earlier line.
    const { rows: files } = await db.pool.query<{ id: string; declared: string; record_count: number }>(
      `SELECT id, declared_total_cents::text AS declared, record_count FROM recon_files
        WHERE rail = 'card_issuing' AND state = 'completed'`,
    );
    expect(files.length).toBeGreaterThanOrEqual(6);
    let firstDeliveries = 0;
    for (const f of files) {
      const cash = await num(
        `SELECT COALESCE(sum(CASE WHEN e.direction = 'credit' THEN e.amount_cents ELSE -e.amount_cents END), 0)::text AS n
           FROM ledger_entries e JOIN recon_postings p ON p.ref_id = e.ref_id
          WHERE p.file_id = $1 AND e.account_id = 'acc_payout_clearing_usd'`,
        [f.id],
      );
      const { rows: own } = await db.pool.query<{ net: string; n: string }>(
        `SELECT COALESCE(sum(CASE WHEN direction = 'outbound' THEN net_amount_cents ELSE -net_amount_cents END), 0)::text AS net,
                count(*)::text AS n
           FROM recon_records WHERE first_file_id = $1`,
        [f.id],
      );
      expect(cash, `seed ${SEED} file ${f.id}`).toBe(Number(own[0]?.net));
      if (Number(own[0]?.n) === f.record_count) {
        firstDeliveries += 1;
        expect(cash, `seed ${SEED} file ${f.id} declared net`).toBe(Number(f.declared));
      }
    }
    expect(firstDeliveries).toBeGreaterThanOrEqual(6);

    // 3. card_settlement still owes exactly the movements nobody settled, and each match took out
    //    its movement's LEDGER amount.
    expect(await balance(db, CARD_SETTLEMENT), `seed ${SEED}`).toBe(await num(
      `SELECT COALESCE(sum(CASE WHEN t.kind = 'refund' THEN -t.amount_cents ELSE t.amount_cents END), 0)::text AS n
         FROM card_transactions t
        WHERE NOT EXISTS (SELECT 1 FROM card_settlement_matches m WHERE m.card_txn_id = t.id)`,
    ));
    expect(await num(
      `SELECT count(*)::text AS n
         FROM card_settlement_matches m JOIN card_transactions t ON t.id = m.card_txn_id
        WHERE (SELECT sum(e.amount_cents) FROM ledger_entries e
                WHERE e.ref_id = m.settle_ref_id AND e.account_id = $1) <> t.amount_cents`,
      [CARD_SETTLEMENT],
    ), `seed ${SEED}`).toBe(0);

    // 4. Interchange: matched purchases' minus matched refunds'.
    expect(await balance(db, INTERCHANGE), `seed ${SEED}`).toBe(await num(
      `SELECT COALESCE(sum(CASE WHEN t.kind = 'refund' THEN -m.interchange_cents ELSE m.interchange_cents END), 0)::text AS n
         FROM card_settlement_matches m JOIN card_transactions t ON t.id = m.card_txn_id`,
    ));

    // 5. At most one match per movement and per record (the keys say so; prove the data agrees).
    expect(await num(`SELECT count(*) - count(DISTINCT card_txn_id) AS n FROM card_settlement_matches`)).toBe(0);
    expect(await num(`SELECT count(*) - count(DISTINCT record_id) AS n FROM card_settlement_matches`)).toBe(0);
    expect(await num(`SELECT count(*)::text AS n FROM card_settlement_matches`)).toBeGreaterThan(10); // vacuity

    // 6. Every file-detected issuing break parked exactly one suspense posting; none other did.
    expect(await num(
      `SELECT count(*)::text AS n FROM recon_breaks b
        WHERE b.rail = 'card_issuing' AND b.classification IN ('unmatched_in_file', 'amount_mismatch')
          AND (b.suspense_ref_id IS NULL
               OR (SELECT count(*) FROM recon_postings p WHERE p.ref_id = b.suspense_ref_id AND p.kind = 'suspense') <> 1)`,
    ), `seed ${SEED}`).toBe(0);
    expect(await num(
      `SELECT count(*)::text AS n FROM recon_breaks WHERE rail = 'card_issuing' AND classification IN ('unmatched_in_file', 'amount_mismatch')`,
    )).toBeGreaterThan(3); // vacuity: the perturbations produced breaks

    // 7. Redelivering every report posts nothing.
    const entries = await num(`SELECT count(*)::text AS n FROM ledger_entries`);
    for (const bytes of sentBytes) {
      const again = await ingestReport([], { bytes });
      expect(again, `seed ${SEED}`).toMatchObject({ outcome: 'no_op', postingsMade: 0 });
    }
    expect(await num(`SELECT count(*)::text AS n FROM ledger_entries`)).toBe(entries);
  });
});
