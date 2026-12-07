/**
 * Split 15 — the card network's side of settlement: the daily report the network sends the
 * ISSUER. It lists every purchase and refund the network cleared against our cards, with the
 * interchange on each, and a trailer declaring the net cash the network takes from the
 * platform's settlement account. It sits next to `IssuingNetworkDriver` because it is the
 * network's artifact (15's plan D8). 11's `issuerParser` reads it; a round-trip test pins the two
 * together.
 *
 * Format (15-card-settlement/spec.md §6.1, widened by 16-card-chargebacks/spec.md §6.6):
 *   business_date,network_txn_id,record_type,amount_cents,interchange_cents,currency,cleared_at
 *   …one line per cleared purchase, refund, chargeback or representment…
 *   T,<business_date>,<count>,<purchases>,<refunds>,<chargebacks>,<representments>,
 *     <net interchange>,<declared net>
 * Net interchange is earned on purchases and representments and given back on refunds and
 * chargebacks; the declared net is what the network takes: purchases + representments −
 * refunds − chargebacks − net interchange.
 */

export interface IssuerSettlementLine {
  /** 14's `card_transactions.network_txn_id`: the id the network assigned to the movement. */
  networkTxnId: string;
  /** Split 16 adds the chargeback (the network pays the issuer back) and the representment
   *  (the merchant takes it again). */
  type: 'purchase' | 'refund' | 'chargeback' | 'representment';
  amountCents: number;
  /** Earned on a purchase or a representment, given back on a refund or a chargeback.
   *  0 <= interchange < amount. */
  interchangeCents: number;
  clearedAt: string;
}

const HEADER =
  'business_date,network_txn_id,record_type,amount_cents,interchange_cents,currency,cleared_at';

/** Renders the report exactly as the network sends it. No validation: tests use this to build
 *  malformed reports on purpose, and the parser is the one that must refuse them. */
export function renderIssuerSettlementReport(
  businessDate: string,
  lines: readonly IssuerSettlementLine[],
): Buffer {
  const totals = { purchase: 0, refund: 0, chargeback: 0, representment: 0 };
  let netInterchange = 0;
  const body = lines.map((l) => {
    totals[l.type] += l.amountCents;
    netInterchange += l.type === 'purchase' || l.type === 'representment' ? l.interchangeCents : -l.interchangeCents;
    return `${businessDate},${l.networkTxnId},${l.type},${l.amountCents},${l.interchangeCents},USD,${l.clearedAt}`;
  });
  const declaredNet =
    totals.purchase + totals.representment - totals.refund - totals.chargeback - netInterchange;
  const trailer =
    `T,${businessDate},${lines.length},${totals.purchase},${totals.refund},${totals.chargeback},` +
    `${totals.representment},${netInterchange},${declaredNet}`;
  return Buffer.from(`${[HEADER, ...body, trailer].join('\n')}\n`, 'utf8');
}

/** Interchange the simulated network applies to a purchase: 1.5% rounded down, never the whole
 *  amount. Real schedules vary by card, merchant and region; one flat rate is enough here. */
export function simulatedInterchange(amountCents: number): number {
  return Math.min(Math.floor((amountCents * 15) / 1000), amountCents - 1);
}
