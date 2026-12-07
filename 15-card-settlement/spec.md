# Split 15 — Card Network Settlement

**Requirements owned:** F14 (settle card spend with the network, promoted from X3 on 2026-12-07 as
the second v2 extension; the rest of X3 stays excluded, §2).
**Depends on:** 02 (**API**: `postEntries`, the chart of accounts, `SINGLETON_KINDS`) · 11 (**API and
schema**: the ingest pipeline's file/run lifecycle, record dedupe, the postings guard, breaks queue,
resolutions and four-eyes) · 14 (**schema**: `card_transactions`, every posted card movement keyed by
the network's own transaction id; the `card_settlement` singleton) · 01 (`Money`, `withTransaction`,
`enqueueEvent`, config) · 13 (**pattern**: the coverage map, the by-construction ledger-write
allow-list).
**Consumed by:** 13 (coverage; the audit triggers already cover every posting this split makes),
finance-ops through 11's queue (breaks on `rail = 'card_issuing'`).

---

## 1. Purpose

Split 14 made card spend real: every clearing debits a wallet and credits `card_settlement`, every
refund does the reverse. Its own spec left the other half open. **`card_settlement` only accumulates.**
Nothing pays the network, nothing records the interchange the platform earns as issuer, and nothing
checks that the network's account of what it collected agrees with ours.

Once a day the network sends the issuer a **settlement report**: every purchase and refund it cleared
for the business date, the interchange on each, and the net amount it is taking from the platform's
settlement account. This split ingests that report through 11's pipeline, matches each line to the
`card_transactions` row 14 posted, and settles what agrees:

- `card_settlement` is paid down by exactly what was cleared;
- `interchange_revenue` is credited with what the issuer earned;
- `payout_clearing` records the cash that left.

What does not agree goes to `suspense` and 11's finance-ops queue. The rule is the same as 11's: **post
the known part, park the difference, never guess.**

The load-bearing claim: **after a report is ingested, the cash this split posts equals the report's
own declared net, to the cent, whatever its lines matched.** Matched lines, mismatched lines and lines
we have never heard of all reach `payout_clearing`. The only difference is whether the other side is
`card_settlement` or `suspense`.

---

## 2. Scope

### In scope

| Area | Detail |
|---|---|
| Report | The issuer settlement CSV (§6.1): header, one line per cleared purchase or refund, a trailer carrying count, totals and net. Parsed all-or-nothing, trailer-checked, PAN-free |
| Pipeline | A third rail, `card_issuing`, on 11's `ingestSettlementFile`: same file hash, run claim, crash-resume, record dedupe and completion. Only the apply step is new |
| Matching | Exact, on the network's transaction id, against 14's `card_transactions` (§6.2) |
| Postings | One settle posting per matched line, one suspense posting per unexplained line or delta (§6.3) |
| Ledger | New internal singleton kind `interchange_revenue` |
| Ledger-side breaks | A posted card movement no report has settled after `RECON_CARD_SETTLE_DAYS` opens a `stale_pending` break, which a later match auto-resolves (§6.4) |
| Discovery | The nightly run lists the report by key prefix and alarms when one is missing (§6.5) |
| Simulator | The network side's report renderer, used by tests to produce exact and perturbed reports |

### Out of scope (and which split owns it instead)

| Not mine | Owner | Why |
|---|---|---|
| Matching the network's debit on the platform's bank statement | 11 (bank side) | The wire appears in the bank's own file. Upgrade trigger: a real settlement bank feed |
| Network fees and assessments | X3 (remainder) | v1's report carries interchange only. A fee line is rejected loudly, not ignored |
| Issuer-filed chargebacks (a cardholder disputing a purchase) | X3 (remainder) | Unchanged from 14's scope |
| Multi-currency settlement | X4 | USD only, like every rail |
| New finance-ops routes | 11 | `GET /breaks?rail=card_issuing` and `POST /runs` with `rail: 'card_issuing'` already exist |

---

## 3. Data model

Three migrations, the same shape as 14's for the same reasons:
- `0029_card_settlement_enums` adds `account_kind 'interchange_revenue'`. Postgres refuses to use an
  enum value in the transaction that added it.
- `0030_card_settlement` makes the schema changes below.
- `0031_card_settlement_validate` validates the re-created owner CHECK outside 0030's lock.

### 3.1 The `interchange_revenue` singleton

`acc_interchange_revenue_usd`, kind `interchange_revenue`, owner NULL. Interchange is credited on
every settled purchase and debited on every settled refund. It is the card program's revenue line,
kept apart from `fee_revenue` (merchant fees) so finance can read the two separately.

- `chk_accounts_owner` is re-created with the kind among the owner-less ones: `NOT VALID` in 0030,
  then `VALIDATE` in 0031.
- 02's `SINGLETON_KINDS` and `CHART_OF_ACCOUNTS` gain the kind and the row.

### 3.2 11's tables learn the rail

| Table | Change |
|---|---|
| `recon_files`, `recon_records`, `recon_breaks` | The `rail` CHECK admits `'card_issuing'` |
| `recon_breaks` | New column `card_txn_id text REFERENCES card_transactions(id)`. `recon_breaks_has_a_side` becomes "record, expectation or card transaction". New unique index `(card_txn_id, classification) WHERE card_txn_id IS NOT NULL` makes the ledger-side sweep idempotent |

`settlement_expectations` is untouched. A card movement is not pending: 14 posted it settled, and what
is outstanding is the payment to the network, which is what `card_settlement`'s balance already
states.

### 3.3 `card_settlement_matches`

One row per card movement the network has settled. The key is the card movement, so a movement
settles at most once, whatever the network sends later.

| Column | Type | Rule |
|---|---|---|
| `card_txn_id` | `text` PK | `REFERENCES card_transactions(id)` |
| `record_id` | `text` | `NOT NULL UNIQUE REFERENCES recon_records(id)`: one line settles one movement |
| `file_id` | `text` | `NOT NULL REFERENCES recon_files(id)` |
| `settle_ref_id` | `text` | `NOT NULL UNIQUE`, the derived `rcn_` ref of the settle posting |
| `network_amount_cents` | `bigint` | `> 0`, what the network cleared |
| `interchange_cents` | `bigint` | `>= 0` |
| `matched_at` | `timestamptz` | `NOT NULL DEFAULT now()` |

Append-only: `UPDATE` and `DELETE` raise (10's audit-store precedent, as 11 adopted for resolutions).

---

## 4. Public interface

`@app/reconciliation`:

```ts
// The third rail. ingestSettlementFile, runNightlyIngest and POST /runs accept it unchanged.
type Rail = 'bank_ach' | 'card_network' | 'card_issuing';

// Opens stale_pending breaks for card movements no report has settled after
// RECON_CARD_SETTLE_DAYS. Idempotent; a later match auto-resolves.
export function sweepUnsettledCardTransactions(args: { asOf: Date }): Promise<{ breaksOpened: number }>;
```

`@app/cards` (the network simulator side):

```ts
export interface IssuerSettlementLine {
  networkTxnId: string;
  type: 'purchase' | 'refund';
  amountCents: number;
  interchangeCents: number;
  clearedAt: string; // ISO timestamp
}
// Renders the network's report: header, lines, trailer with the totals and the declared net.
export function renderIssuerSettlementReport(businessDate: string, lines: IssuerSettlementLine[]): Buffer;
```

No new HTTP routes and no new scopes. 11's finance-ops surface (`recon:read` / `recon:write`) covers
the new rail.

---

## 5. HTTP surface

Unchanged. `POST /v1/ops/reconciliation/runs` with `{ rail: 'card_issuing', s3Bucket, s3Key }` or
`{ businessDate }` runs the pipeline. `GET /v1/ops/reconciliation/breaks?rail=card_issuing` lists its
breaks. The route classes and degradation rows are 11's.

---

## 6. Mechanisms

### 6.1 The report

S3 key `card_issuing/issuer_settlement/{businessDate}/{name}.csv` in the settlement bucket.

**Signed (plan V5).** The object carries `x-amz-meta-signature`: hex HMAC-SHA256 over the exact
bytes. The key is HMAC-SHA256(`CARD_ISSUING_WEBHOOK_SECRET`, `issuer-settlement-report/v1`): the
network's shared secret, with a label so a webhook signature never verifies as a report signature.
The prefix has no trusted registry the way 04's files do, so the signature is the only proof the
network wrote the report. It is checked in a constant-time compare before parsing. A report that
fails the check is rejected unparsed as `settlement_file_unauthenticated`. The same bytes,
delivered again with a valid signature, ingest normally.

```
business_date,network_txn_id,record_type,amount_cents,interchange_cents,currency,cleared_at
2026-12-06,ntx_000001,purchase,2500,38,USD,2026-12-06T14:02:11Z
2026-12-06,ntx_000002,refund,1000,15,USD,2026-12-06T16:40:00Z
T,2026-12-06,2,2500,1000,23,1477
```

- **Trailer** fields (11's `T,` convention): the business date, line count, purchase total, refund
  total, net interchange (purchases' interchange minus refunds'), and the declared net. The date
  rides the trailer so a report with no lines still names its day.
- **Declared net:** `purchases − refunds − net interchange`. This is the cash the network takes from
  the platform's settlement account; a negative net means cash comes back.
- **Line rules:**
  - `record_type` is `purchase` or `refund`, and anything else rejects the file, including a fee line
    (§2).
  - `currency` is `USD`.
  - `0 <= interchange < amount`.
  - Every line carries the trailer's business date.
  - A `network_txn_id` appears at most once. The network sends one line per cleared transaction; a
    repeat would force a guess about whether cash moved twice, so the report is malformed instead.
  - No field may carry a Luhn-valid card number: the same check 14's webhook ran over these same
    ids, so a digit-heavy network reference is not mistaken for a PAN. Unlike 11's acquiring
    parser, which drops a PAN-shaped field, a network report carrying one is rejected whole.
- **Trailer mismatch:** if the count, any total, or the net disagrees with the body, the file is
  rejected as truncated. A rejected file writes nothing (11's rule).
- **Normalized record:**
  - `rail_reference` = `network_txn_id`;
  - `direction` = `outbound` for a purchase (cash leaves) and `inbound` for a refund;
  - `gross` = amount, `fee` = interchange (the part of the gross the network nets out), `net` =
    `gross − fee`;
  - `record_type` = `settlement`, `effective_date` = business date;
  - `raw` holds the normalized fields only, without the id. The id lives in `rail_reference`, and
    `recon_records`' raw CHECK runs 0011's stricter digit-run pattern.

### 6.2 Matching

Exact, on the network's own id, with no fuzzy passes. 14 stores the network transaction id on every
posted movement (`card_transactions.network_txn_id`, unique), so a line that does not match exactly
is a break, not a candidate for a guess. Each unmatched line in file order, in its own transaction,
locks the card movement with that id (`FOR UPDATE`) and classifies:

| Case | Classification | Effect |
|---|---|---|
| No movement with that id; or a purchase against a refund, or the reverse | `unmatched_in_file` | Suspense posting for the line's net; record `broken` |
| The movement already has a `card_settlement_matches` row (the network settled it twice) | `unmatched_in_file` | Same: the cash moved again, and nothing in the ledger explains it |
| Amounts agree | matched, pass `P1` | Settle posting (§6.3); match row; record `matched`; any open `stale_pending` break on the movement auto-resolves |
| Amounts differ, and the ledger amount still exceeds the interchange | `amount_mismatch` | Settle the ledger amount; suspense posting for the delta; match row; record `broken` |
| Amounts differ, and the ledger amount does not exceed the interchange | `unmatched_in_file` | Suspense for the whole net: no meaningful settle posting exists |

A purchase line matches `capture` and `force_capture`; a refund line matches `refund`. Severity is
`high` at or above `RECON_HIGH_SEVERITY_CENTS` (11's knob).

### 6.3 Postings

All legs are `settled`, refs are derived (`rcn_…`), and every posting is guarded by
`recon_postings` inserted first (11's §6.4 layer 3). Below, `L` is the ledger amount, `G` the
network's amount, and `I` the interchange.

**Settle a purchase** (ref = derive('settle', `card_issuing:<record sha>`)):

| Leg | Account | Amount |
|---|---|---|
| debit | `card_settlement` | `L` |
| credit | `interchange_revenue` | `I` (omitted when 0) |
| credit | `payout_clearing` | `L − I` |

**Settle a refund:** the mirror. Credit `card_settlement` `L`, debit `interchange_revenue` `I`, debit
`payout_clearing` `L − I`.

**Suspense:** 11's two-leg `postSuspense`, always against `payout_clearing`, so 11's
`reclassify_to_account` and `write_off` resolutions work unchanged.
- An unexplained line parks its net `G − I` in the line's cash direction.
- A delta parks `|G − L|`. It takes the line's cash direction when the network moved more than the
  ledger says, and the opposite direction when it moved less.

**Why the declared-net claim (§1) holds** (for a first delivery; an amended file's repeated lines
were paid by the earlier file, §8 #2): for every line the `payout_clearing` legs sum to `G − I`
in the line's direction.
- Matched: `G = L`, so the settle leg is `G − I`.
- Mismatched: `(L − I)` plus the signed delta `(G − L)` is `G − I`.
- Unexplained: `G − I`.

Summed over the file, that is the trailer's declared net. The §9 property test checks this per file.

### 6.4 Ledger-side breaks

`sweepUnsettledCardTransactions({ asOf })` finds every card movement older than
`RECON_CARD_SETTLE_DAYS` (default 3) with no match row.
- For each one it opens a `stale_pending` break: `rail = 'card_issuing'`, `card_txn_id` set, no run,
  `business_date` = the movement's date.
- `ON CONFLICT DO NOTHING` on the card-movement unique index makes it idempotent.
- It makes no posting. The liability is already in `card_settlement`, and the question for finance is
  only "why has the network not taken it".
- A later report that matches the movement auto-resolves the break in the same transaction as the
  settle posting.
- 11's legal actions for the class apply unchanged: `no_action_required`, and `write_off`, which is
  bookkeeping only because no suspense position exists.

The reconciliation service tick runs it next to 11's `sweepStalePending`.

### 6.5 Discovery

`runNightlyIngest` gains the rail. For `card_issuing` it lists the bucket under
`card_issuing/issuer_settlement/{businessDate}/` and ingests every object there. This is not 04's
`settlement_files` registry: the issuing network is not one of 04's simulated rails, and an external
network drops its file into a prefix. A business date with no report raises `recon.file.missing`,
exactly like the other rails. A day with no card activity still has a report, with zero lines.

### 6.6 Idempotence and crash-resume

All of 11's layers apply unchanged:
- same bytes, same file;
- the record hash is global per rail;
- postings are inserted first under derived refs;
- breaks are unique per subject and class;
- `postings_made` counts in each posting's own transaction.

Two more come from this split:
- the `card_settlement_matches` primary key: a movement settles once;
- the unique `record_id`: a line settles one movement.

A crash between lines resumes at the first line still `unmatched`. Every finished line has its
effect, and no line has half of one.

---

## 7. Events

No new event types. The new rail emits 11's existing events with `rail: 'card_issuing'`:
- `recon.run.completed`, `recon.file.rejected`, `recon.file.missing`;
- `recon.break.opened`, `recon.break.resolved`.

A settled line emits `recon.settlement.posted`, with these payload fields:
- `refId`: the settle ref;
- `cardTxnId`;
- `recordIds`;
- `pass` = `P1`;
- `amountCents`;
- `interchangeCents`;
- `clearingAccountId` = `card_settlement`.

---

## 8. Failure modes

| # | Failure | Behaviour |
|---|---|---|
| 1 | The same report delivered twice | 11's file hash: the second run is a `no_op` with zero postings |
| 2 | An amended report repeats some lines | Record dedupe: repeated lines are skipped, and new lines settle |
| 3 | Crash mid-file | Resume settles the remaining lines. Totals equal a single clean run |
| 4 | The network settles one movement twice | The second line is `unmatched_in_file` with its cash in suspense. The movement settled once |
| 5 | A report line for a movement 14 never posted | `unmatched_in_file`, suspense. 14's clearing may still arrive; finance reclassifies to `card_settlement` |
| 6 | A refund line for a movement that is a purchase | `unmatched_in_file`: kind is part of the match |
| 7 | Two runs of the same file at once | 11's active-run index: the second gets 409 `run_in_progress` |
| 8 | A malformed, truncated or PAN-carrying report, or one repeating a `network_txn_id` | Rejected, `recon.file.rejected`, nothing written |
| 9 | An unsigned, tampered or wrongly keyed report (plan V5) | Rejected unparsed as `settlement_file_unauthenticated`, `recon.file.rejected`, nothing written. The nightly run does not alarm `recon.file.missing` for that day: the rejection is the alarm |
| 10 | An operator matches an issuing break to an expectation (plan V5) | 422: the rail has no expectations. 11's queue also refuses any break matched to another rail's expectation, at proposal and at approval |
| 11 | Read-only mode | 11's route classes apply. The nightly tick is not a request and keeps running, as 11's does today |

---

## 9. Test plan

| Suite | What it proves |
|---|---|
| `card-settlement-report.test.ts` (unit) | The parser accepts a well-formed report and rejects each of: a wrong header, a short row, an unknown type, a fee line, interchange ≥ amount, a non-USD line, a trailer count or total or net mismatch, and a PAN-shaped field. The renderer and parser round-trip |
| `card-settlement.int.test.ts` | An exact report settles every line. `card_settlement` drops by purchases minus refunds, `interchange_revenue` gains the net interchange, and `payout_clearing` moves by exactly the declared net. One test per §6.2 row. A redelivered report is a `no_op`, and an amended one settles only its new lines |
| `card-settlement-sweep.int.test.ts` | An unsettled movement past the window opens one `stale_pending` break, twice-run still one. A later matching report auto-resolves it, and a movement inside the window is left alone |
| `card-settlement-resume.int.test.ts` | A fault after N lines, then a resume: postings across attempts equal one clean run, and no line is half-applied |
| `card-settlement-queue.int.test.ts` | An issuing break resolves through 11's routes. `write_off` empties suspense to `fee_revenue`, and `reclassify_to_account` to `card_settlement` uses four-eyes rules unchanged |
| `card-settlement.property.int.test.ts` | Seeded: real card traffic through 14's network driver, then a report with random drops, duplicates, amount changes, unknown lines and redeliveries, ingested with random crashes. Invariants §9.1 |
| `upgrade.int.test.ts` | 0029–0031 apply over a live 0028 database. The owner CHECK validates, and the singleton is seeded |

### 9.1 Invariants

1. The ledger sums to zero and every account equals its re-sum (02).
2. For every completed `card_issuing` file, the `payout_clearing` legs of the refs it posted sum to
   the signed net of the lines it ingested first. For a file that repeats no earlier line (every
   first delivery), that is the trailer's declared net.
3. `card_settlement`'s balance equals captures minus refunds over the card movements with **no**
   match row. Each match took exactly its movement's ledger amount out, never the network's.
4. `interchange_revenue` equals the interchange of matched purchases minus that of matched refunds.
5. Every card movement has at most one match row, and every record at most one.
6. Every `unmatched_in_file` and `amount_mismatch` break on the rail has exactly one suspense
   posting. Every `stale_pending` break has none.
7. A re-run of every file posts nothing.

---

## 10. Definition of done

1. `0029`–`0031` apply on a fresh database and over a live `0028` one. The owner CHECK validates, and
   `acc_interchange_revenue_usd` is seeded.
2. The report parser is all-or-nothing and trailer-checked, rejects fee lines and PANs, and
   round-trips with the renderer.
3. Every §6.2 case posts exactly §6.3's legs, and the declared net reaches `payout_clearing` for
   every file.
4. A redelivered report posts nothing; an amended one posts only its new lines; a crashed run resumes
   to the same totals.
5. Unsettled card movements open `stale_pending` breaks idempotently, and a later match auto-resolves
   them.
6. Issuing breaks resolve through 11's queue unchanged, including four-eyes.
7. The property test holds every §9.1 invariant.
8. The service tick runs the issuing ingest and the sweep. The by-construction ledger-write
   allow-list still holds, since `@app/reconciliation` is already on it.
9. F14 is claimed by `15-card-settlement` in the coverage map and discharged by named tests. The
   coverage audit has 0 gaps.

---

## 11. Open questions for the plan

1. Should a missing report alarm on a day with no card activity at all? (Proposed: yes; the network
   always sends one.)
2. `payout_clearing` as the cash leg versus a dedicated network-cash account. (Proposed:
   `payout_clearing`; plan D4.)
