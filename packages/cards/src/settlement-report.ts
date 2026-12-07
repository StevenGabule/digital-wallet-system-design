/**
 * Split 15 — the card network's side of settlement: the daily report the network sends the
 * ISSUER. It lists every purchase and refund the network cleared against our cards, with the
 * interchange on each, and a trailer declaring the net cash the network takes from the
 * platform's settlement account. It sits next to `IssuingNetworkDriver` because it is the
 * network's artifact (15's plan D8). 11's `issuerParser` reads it; a round-trip test pins the two
 * together.
 *
 * Format (15-card-settlement/spec.md §6.1):
 *   business_date,network_txn_id,record_type,amount_cents,interchange_cents,currency,cleared_at
 *   …one line per cleared purchase or refund…
 *   T,<business_date>,<count>,<purchases>,<refunds>,<net interchange>,<declared net>
 */

export interface IssuerSettlementLine {
  /** 14's `card_transactions.network_txn_id`: the clearing or refund id the network assigned. */
  networkTxnId: string;
  type: 'purchase' | 'refund';
  amountCents: number;
  /** What the issuer earns on a purchase, or gives back on a refund. 0 <= interchange < amount. */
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
  let purchases = 0;
  let refunds = 0;
  let netInterchange = 0;
  const body = lines.map((l) => {
    if (l.type === 'purchase') {
      purchases += l.amountCents;
      netInterchange += l.interchangeCents;
    } else {
      refunds += l.amountCents;
      netInterchange -= l.interchangeCents;
    }
    return `${businessDate},${l.networkTxnId},${l.type},${l.amountCents},${l.interchangeCents},USD,${l.clearedAt}`;
  });
  const declaredNet = purchases - refunds - netInterchange;
  const trailer = `T,${businessDate},${lines.length},${purchases},${refunds},${netInterchange},${declaredNet}`;
  return Buffer.from(`${[HEADER, ...body, trailer].join('\n')}\n`, 'utf8');
}

/** Interchange the simulated network applies to a purchase: 1.5% rounded down, never the whole
 *  amount. Real schedules vary by card, merchant and region; one flat rate is enough here. */
export function simulatedInterchange(amountCents: number): number {
  return Math.min(Math.floor((amountCents * 15) / 1000), amountCents - 1);
}
