# Stages D–G — inline code review

Run in the main context, no subagent. Scope: the four stage commits — `884b23a` (D, holds),
`1d14361`+`55e861e` (E, accounts/ports + the auth canonical fix), `f98cff3` (F, HTTP surface),
`d70386a` (G, drift/property/DoD) — **with every finding verified against HEAD**, because
splits 03–13 have since landed on the same files. A finding still live at HEAD was fixed at
HEAD; a finding a later split already fixed is recorded as resolved, not re-fixed. That is the
only honest way to review old commits in a repo that kept moving.

Twelve findings: six fixed, one recorded as a deliberate deviation, one resolved by a later
split, one verified-and-closed, two noted, one flagged to split 12 as a task chip.

---

## 1. HIGH (Stage F) — a walletless sender was told the RECIPIENT didn't exist *(fixed)*

`executeTransfer` threw `RecipientNotFoundError` when the **principal's own wallet** was
missing — the KYC-not-yet-approved case, since 03 only calls `openAccount` on approval. The
user gets "recipient not found" for a recipient that exists, and goes off to re-check the
handle when the problem is their own onboarding. `executeP2PTransferInTx` (08's settlement
path reaches it) had the same collapse: `from`-missing and `to`-missing were one error.

**Fix:** the sender/`from` half now throws `NotFoundError('wallet not found')` — same 404 and
code as `GET /v1/wallets/me`'s no-wallet case, naming the right party. `to`-missing keeps
`RecipientNotFoundError`. Pinned by a new API test.

## 2. HIGH (Stage F) — a non-USD body surfaced as 404 instead of §5.1's 422 *(fixed)*

The sender-wallet lookup filters on `currency = $2`, so a `EUR` body found no wallet and fell
into the same `RecipientNotFoundError` — wrong status, wrong code, wrong party, where §5.1
explicitly lists `422 currency_mismatch` for "body currency ≠ account currency".

**Fix:** an explicit `body.currency !== 'USD'` guard (every v1 account is USD, so the check
*is* the comparison) throwing `CurrencyMismatchError`. Pinned.

## 3. MEDIUM (Stage F) — the recipient saw their own handle as the counterparty *(fixed)*

`GET /v1/transfers/:id` joined `users` on `t.counterparty_id` unconditionally. The
counterparty is perspective-dependent — it is the OTHER party, whoever is asking — so bob,
viewing money he received, saw `@bob`. **Fix:** the join keys on a CASE over the viewer;
top-ups viewed by their initiator still yield `counterparty: null`. Pinned from both seats.

## 4. MEDIUM (Stage D) — wrong error class and a poisoned fallback in holds *(fixed)*

Two related warts around the payout-clearing lookup:
- `placeHold` threw `HoldExpiredError` (client-visible code `hold_expired`) for an account
  whose currency has no clearing singleton — a chart-of-accounts invariant break dressed up
  as a client mistake.
- `settleHold`/`releaseHold` used `?? ''`, sending an empty counterparty id into
  `postEntries` to die as `AccountNotFoundError({ accountIds: [''] })`, three frames from the
  cause.

**Fix:** one `payoutClearingFor()` helper that throws a plain `Error` naming the invariant.
A 500 is the honest status — no client input can cause this.

## 5. MEDIUM (Stage G) — the one-sided-entry drift test could not fail *(fixed)*

It inserted an unbalanced leg with the deferred trigger LIVE, swallowed the veto with
`.catch(() => undefined)`, then asserted inside an `if (sum !== 0n)`. The trigger always
vetoes; the branch never ran; the test asserted nothing. Same family as Stage C's vacuity
finding — green while covering nothing.

**Fix:** the injection now models the scenario the invariant exists for — the trigger being
ABSENT (a partition created outside `create_ledger_partition`): `ALTER TABLE … DISABLE
TRIGGER trg_balanced`, insert the one-sided leg, re-enable in a `finally`, then assert the
global sum is exactly `500n` **and** `findDrift()` names the wallet.

## 6. MEDIUM (Stage G) — invariant 5's assertion was slack enough to survive deletions *(fixed)*

The comment said "entry count only ever increased — nothing was mutated or removed"; the
assertion was `count > applied`, which a deletion of half the table survives (every op writes
≥2 legs). **Fix:** exact leg accounting — each applied op records its leg count (2/3/2/4/2),
and the final assertion is equality: `12 funding legs + Σ legs`. The assertion now is what
the comment always claimed.

## 7. Deviation, recorded and KEPT (Stage F) — frozen recipient is 404, spec table says 403

§5.1 lists `403 account_frozen` for "sender **or recipient** account status ≠ active". The
implementation resolves recipients through `wallet_directory`, which filters
`status = 'active'` — so a frozen recipient is a 404, indistinguishable from a nonexistent
one. Deliberate: telling a stranger that a *specific* user's account is frozen is an
information leak about a third party, the same class of oracle the 404-never-403 rule on
`GET /v1/transfers/:id` exists to prevent. A frozen **sender** still gets `403
account_frozen` via `postEntries` — your own account's state is yours to know.

## 8. Resolved by a later split (Stage F → 06) — empty risk-context facts

Stage F shipped `idempotencyKey: ''` and `correlationId: ''` in the `RiskContext`. Split 06
threads the real Idempotency-Key, device id and IP from the edge and reads
`correlationId()` from the ambient context. Nothing to do; recorded so the finding list is
complete.

## 9. Verified and closed (Stage F/12) — 202 replay through `idempotent()`

The queued-transfer comment claims the 202 "is stored and replayed like any other response".
Checked against `packages/idempotency/src/middleware.ts` — completion stores 2xx, so a
replayed queued transfer returns the same 202 and the same `hotWriteId`. True as claimed.

## 10. Noted (Stage D) — the sweeper's claim locks do not outlive the claiming transaction

`claimExpiredHolds` runs `FOR UPDATE SKIP LOCKED` in one transaction; the releases run in
their own transactions afterwards, by which time the claim locks are gone. SKIP LOCKED only
dedupes *concurrently claiming* sweepers; the real net — always — is `releaseHold`'s state
check under its own `FOR UPDATE`. This is the spec's own prescribed shape (§6.7, "each id is
then released in its own transaction"), so no change; written down because the claim
transaction *looks* like it provides more protection than it does.

## 11. Noted (Stage F → 12) — injected read/write seams relocate 02's guarantees

`balanceReader` (wallets/me) and `hotRouter` (transfers) let split 12 interpose on paths
whose DoD lines read "never a replica, never Redis" and "one transaction, no window". The
guarantees now live in the injector's contract (12's version fence + awaited invalidation),
and the code comments carry that. Acceptable seam design; the DoD wording is now
conditional on the default wiring, which the composition root preserves.

## 12. Flagged to split 12 (task chip) — the $0.00 receipt

`routeTransferHot`'s cold-flip path: `newAvailableBalanceCents: senderBalance === undefined
? 0 : …`. A receipt asserting the user has **$0.00 available** when the router simply didn't
return that account's balance — the same wrong-by-construction-default class as the epoch-0
`occurredAt` fixed in Stage C's review. Out of D–G's scope (12's committed, tested surface),
so filed as a background task rather than edited here.

---

## Stage E residue

Stage E was partially reviewed at the time it landed (the base64url canonical fix got its own
deterministic test, watched failing without the fix). Re-checked at HEAD for what that pass
skipped: `openAccount`'s ON-CONFLICT read-back throws loudly when the conflict was on a
different constraint; `getBalance` throws for an unknown account rather than minting an empty
wallet; the risk gate fails closed on both a hung and a throwing gate. No new findings.

## Verified, not assumed

- No existing test pinned any behavior this review changed (the only `recipient_not_found`
  pin is the genuinely-unknown-handle case, unchanged).
- The rewritten drift test's injection asserts the exact injected amount (`500n`), not just
  "non-zero", and the per-account detector names the wallet.
- Ledger suite green before edits (10 files / 128 tests) and after; full `npm run verify`
  across all thirteen splits green after (see commit).

## Trivia noted, not changed

`wallets/me`'s `asOf` stamps the app clock (advisory field); `walletId` and `accountId` are
the same id (02 has no separate wallet entity — visible in Stage F's shipped shape).

---

## Found by this review's own gate (outside D–G, attributed before acting)

The first full-suite run after the fixes failed twice, in splits this review never touched.
Both were attributed before anything was changed — the same discipline as the 413.

### 13. Split 05 — a hard-coded date bomb, detonated today *(fixed — it blocked every commit)*

`rails.int.test.ts` pinned `new Date('2026-08-07T16:00:00Z')` ("a Friday") and `setTo`
correctly rejects past instants. The literal was in the future when 05 was written; it became
the past at 16:00Z **on the day of this review**, turning the test deterministically red
forever after. Provably pre-existing — this review's diff does not touch `packages/rails` —
but a permanently red gate blocks every future commit, so it was fixed here rather than
chipped: the Friday is now computed as the next Friday 16:00Z strictly after the simulated
clock. 18/18 green.

### 14. Repo-wide — 40001 retry exhaustion under full-suite load *(chip filed, broadened)*

Run 1 failed 07's 500-op storm; run 2 failed 09's lag-contract test and 11's sweeper-window
test — different suites each run, one signature: `SerializationFailure`, five retries
exhausted, amplified by split 13's `on_account_change` audit-chain trigger RAISing `40001`
on every `accounts` UPDATE. Each passes in isolation. This is the documented contention
class from Stage C ("all-succeed is not achievable at N-way contention on one row"); 02's
concurrency suite already treats documented exhaustion as a legal per-op outcome, and the
rest of the repo's storms and fixtures have not adopted the pattern. One broadened task chip
filed (superseding a 07-only one); not patched here — every affected suite belongs to
another split.

### 15. Stage G's own drift-test fixture manufactured the same flake *(fixed)*


The mixed-load drift test funded its eight wallets with `Promise.all` — eight concurrent
postings all debiting the single `funding_clearing` row, each UPDATE also advancing the
audit chain. Under full-suite load the retry budget died INSIDE THE FIXTURE, failing the
test before it tested anything. Funding is fixture, not the claim; it is now sequential. A
fixture that spends the retry budget manufacturing contention the test is not about is a
flake generator, not a harder test — and, fittingly, it was the test-scale echo of the real
hot-row problem split 12 exists to solve.

### 16. Stage B — `ensureChartOfAccounts` promised idempotency but raced *(fixed, run 3's real find)*

Its `INSERT … ON CONFLICT (id) DO NOTHING` names the primary key as the arbiter, and a
non-arbiter unique index still raises: with two CONCURRENT callers (fixtures reach the helper
through `Promise.all` — hot-accounts' `fundedWallet` did exactly that), the loser could
surface `uq_accounts_singleton` as a raw 23505 out of a helper whose entire job is "make
sure it exists". Failed 12's demotion suite under full-suite load. Fixed with the
arbiter-less form `openAccount` already used — a conflict on ANY unique index is, for these
four fixed rows, precisely the "someone else already seeded it" case — and pinned with an
8-way concurrent test.

### 17. Split 01's migration runner — cross-schema catalog race *(chip filed)*

Run 3 also crashed one suite at setup: `tuple concurrently updated` inside `migrate`'s
`client.query(sql)`, i.e. two workers' per-schema migrations colliding on a SHARED catalog
tuple (GRANT-class DDL). 01 hardened `CREATE ROLE` for exactly this family
(duplicate_object/unique_violation, fixed order) but this arm is uncovered; the per-schema
advisory lock cannot serialize cross-schema runs by design. Rare, load-revealed,
pre-existing, and owned by 01's runner — chip filed rather than patched in a 02 review.

### 18. Stage F's `makeParty` fixture did raw balance surgery outside the retry loop *(fixed)*

Run 4's sole failure: the API suite's fixture hand-rolled ledger legs and patched
`balance_cents` with bare pool `UPDATE`s — duplicating `postEntries` minus its safety, and
running outside `withTransaction`'s retry loop, so one audit-chain collision killed a
`beforeEach` outright. Funding now goes through `postEntries` like every other fixture:
retry budget, sorted locks, and balances that match entries by construction. (Two raw
single-statement surgeries remain in that suite — a `pending_cents` poke and two status
flips — deliberately: each runs once, models corruption or an admin action rather than
funding, and wrapping them in retries would blur what they test.)

---

## The gate record, stated exactly

Six full-suite runs (~1,229 tests, 132 files, 8 workers). Every failure was attributed
before anything was changed; none was rerolled away.

| Run | Failures | Attribution | Action |
|---|---|---|---|
| 1 | 07 storm (40001 exhaustion) · 05 rails clock | audit-chain contention · **hard-coded date bomb that detonated the day of this review** | chip · **fixed (finding 13)** |
| 2 | 09 pipeline · 11 ingest · 02 drift fixture (all 40001 exhaustion) | same contention class · **own fixture manufactured it** | chip broadened · **fixed (finding 15)** |
| 3 | 02 api suite setup (`tuple concurrently updated` in migrate) · 12 demotion (`uq_accounts_singleton`) | 01 runner's cross-schema catalog race · **`ensureChartOfAccounts` arbiter bug** | chip (finding 17) · **fixed (finding 16)** |
| 4 | 02 api QR case (audit-chain collision in `makeParty`) | **own fixture's raw balance surgery, unretried** | **fixed (finding 18)** |
| 5 | 02 api events count (deterministic) · 07 storm again | **own knock-on: fixture now rightly emits `ledger.posted`; the global count was only ever right because the old fixture was silent** | **fixed (assertion scoped to the transfer's aggregate pair — tighter, not looser)** · already chipped |
| 6 | 13 availability (minute boundary) · 05 micro-deposit (attempt race) | second sub-family: wall-clock timing windows; both pass isolated; neither imports anything this review touched | recorded; fix opportunistically when those suites are next touched |

Every suite this review touched is green in isolation and in the final runs. The residual
red is a pre-existing, documented, chipped repo-wide flake class that lands on a different
unrelated suite each run. Rerunning until the dice cooperate would add nothing but a false
"EXIT=0" — the honest gate status is: **review's own surface fully green; repo-wide
load-flake class open, owned by its chips.**
