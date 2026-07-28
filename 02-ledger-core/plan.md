# Implementation Plan — Split 02, Ledger Core

Hand-written plan against [`spec.md`](spec.md) (§1–§11 plus the §12 amendment appendix).
Not `/deep-plan` output — no `sections/` directory, no section-writer subagents. It follows
the same stage rhythm split 01 used (one stage, one commit, one review), because that rhythm
worked: ten stages, 452 tests, and three real defects caught by the closing audit.

**Prose, not code.** Signatures appear where the spec pins them; nothing here is a function
body. The spec is the *what*; this is the *order*, the *decisions*, and the *traps*.

---

## 1. What this split is, in one paragraph

A double-entry ledger that cannot lose a cent, plus the three HTTP endpoints that make a P2P
transfer feel instant. Entries are append-only and are the source of truth; `accounts` carries
a materialized balance that is a **cache with a strong guarantee** — updated in the same
transaction as the entries, never by a projector, never with a window. Every posting locks its
account rows in sorted ID order under `SERIALIZABLE`, asserts post-state solvency against the
locked rows, writes its legs, updates the cache, and enqueues its event — all or nothing.
Everything else in this split is in service of that one transaction.

---

## 2. Ground truth — what 01 actually provides

Verified against the shipped code, not against the spec's assumptions. §12.1 of the spec
corrects §4.1's claim that everything comes from `@app/core`; here is the real surface 02
consumes.

| Need | Comes from | Notes |
|---|---|---|
| `Money`, `newId`, `AppError` family, `runWithContext`/`currentContext`, `log`, `counter`/`gauge` | `@app/core` | `Money` is branded integer cents, ±$10B, **no division, no `fromFloat`** |
| `Tx`, `withTransaction`, `SerializationFailure`, `PgErrorCode` | `@app/db` | `withTransaction(fn, { isolation: 'serializable' })`; retries `40001`/`40P01`, jittered, `db.txMaxRetries` from config |
| `enqueueEvent` | `@app/outbox` | Validates before insert; **requires ambient `RequestContext`** |
| `Principal`, `requireAuth`, `requireScopes` | `@app/auth` | |
| `idempotent()` | `@app/idempotency` | Mounted as a preHandler; 02 implements none of M3 |
| `buildServer` | `@app/http` | Envelope, error handler, request-context plugin |
| `useTestSchema`, `useTestServer`, `useTestDynamoTable`, `authHeader`, `idempotencyHeader` | `@app/test-support` | Schema per suite, real COMMITs, **no `withRollback` and there never will be** |
| `users (id, handle UNIQUE, phone_e164 UNIQUE)` | `infra/migrations/0002_users.sql` | `id` is `^usr_[0-9abcdefghjkmnpqrstvwxyz]{16}$` |
| Roles `app_rw`, `read_side_ro`, … | `0003_roles_grants.sql` | 02 grants its own tables in its own migration |

Two 01 behaviours that shape 02's code and are easy to discover the hard way:

- **`withTransaction`'s callback may run more than once.** No non-database side effects inside
  it. `enqueueEvent` is sanctioned precisely because it is a row that rolls back.
- **Nested `withTransaction` throws.** `postEntries` takes a `Tx` and never opens its own.

---

## 3. Decisions this plan takes

### 3.1 `Tx` gains its isolation level — the §12.2 unblock *(01 change, additive)*

§4.3 requires `postEntries` to throw `NotInSerializableTransactionError` outside a serializable
transaction. 01's `Tx` exposes `{ attempt, query }` and no isolation, so today that assertion
is unimplementable without `SHOW transaction_isolation` on every posting.

**Decision: add `readonly isolation: 'serializable' | 'read committed'` to `Tx`.** Derived once
in `withTransaction` from the same expression that chooses the `BEGIN`, so the field and the
transaction can never disagree. Purely additive — no behavior change, no signature change, and
01's 452 tests must stay green. This is Stage A's first commit.

Rejected: the `SHOW` round trip. It is correct but costs a round trip on the hottest path in
the system, and it reads like removable overhead to whoever profiles this later.

### 3.2 `getBalanceTx` is dropped — §11 Q2

§4.5 adds it speculatively "for callers that already hold the row lock (05, 07)". 05 and 07 do
not exist. A caller inside a posting already has its post-state balances from step 4's
`RETURNING`. **Drop it.** One fewer way to read a balance, and it is four lines to add the day
05 genuinely needs it. `getBalance` and `resumAccount` ship.

### 3.3 `settleHold` keeps four legs with no short-circuit — §11 Q3

The spec already decided this and gave the reason; the open question only asked for
confirmation from 05's author, who does not exist yet. **Keep four legs.** A special case in
the settle path is the kind of clever that costs a cent, and 11's reconciliation view reading
a uniform four-leg shape is worth more than ~440 saved bytes. Revisit when 05 has an opinion.

### 3.4 `Money` at the API boundary, `bigint` inside — settles §12.7

`Money.parse` throws above `MONEY_MAX` ($10B). Per-leg amounts never approach it, but
`fee_revenue` and the clearing singletons are running totals that only grow, so
`getAccount()` returning `balanceCents: Money` is a latent throw for exactly the accounts
finance cares about.

**Decision:** the repository layer reads money columns as `bigint`, and `Money` is applied
only where a value is a user-facing amount — leg amounts, transfer amounts, `getBalance` on a
`user_wallet`. `Account.balanceCents` and `resumAccount` return `bigint`. §4.2's `Account`
interface changes accordingly and the plan records it as a deviation.

Rejected: raising `MONEY_MAX`. It is the overflow guard on user amounts and weakening it to
accommodate an internal aggregate trades a real protection for a cosmetic one.

Rejected: a separate return type per account kind. It pushes a type-level branch into every
caller to avoid a throw that only a singleton can trigger.

### 3.5 The `postEntries` / ambient-context contradiction — **the one to read twice**

§6.11 pins: "`postEntries` takes a `Tx` and nothing else — no request context, no ambient
async-local state", so that 12 can call it from an SQS FIFO consumer.

§6.3 step 5 has `postEntries` call `enqueueEvent`, and 01's `enqueueEvent` **throws**
`ValidationError('enqueueEvent requires an ambient RequestContext')` when `currentContext()`
is undefined. The `outbox_events.correlation_id` column is `NOT NULL`.

As written, the two paragraphs cannot both hold. The resolution is that §6.11's constraint
means *no ambient state of 02's own invention* — 02 must not read a request object, a
principal, or a wallet id from an ALS it owns. The correlation id is 01's cross-cutting trace
concern, and every entry point into the ledger is responsible for establishing it:

- HTTP handlers get it free from `@app/http`'s `requestContextPlugin`.
- **The hold-expiry sweeper must wrap each tick in `runWithContext`.** It is not under a
  request. This is Stage D and it will fail loudly the first time if forgotten, which is the
  good outcome.
- **Any direct `postEntries` test must wrap itself too.** Stage C's very first test hits this.
- **Recorded as an obligation on split 12:** its queue consumer wraps each message in
  `runWithContext` before calling `postEntries`. Noted here so 12 inherits it as a written
  contract rather than as a production stack trace.

No code change resolves this; it is a documentation and discipline item, and it belongs in
`@app/ledger`'s module docstring where a 12 author will actually read it.

---

## 4. Stage plan

Seven stages. Each is one commit, gated on `npm run verify` green, reviewed before commit —
the split-01 rhythm. Stages are strictly ordered; every one depends on its predecessor.

### Stage A — `Tx.isolation` + `@app/ledger` scaffold

*Not TDD.* Scaffolding and type declarations, same exemption split 01 gave its Stage A.

1. **01 change:** `readonly isolation` on `Tx` (§3.1 above), exported `IsolationLevel`,
   derived once in `withTransaction`. 01's suite must stay green — that is the gate.
2. `packages/ledger/` — `package.json` (`@app/ledger`), `src/index.ts`. Add to the workspace;
   no build step, `.ts` imports carry the extension.
3. §4.2 domain types: `AccountKind`, `Direction`, `EntryState`, `HoldState`, `Leg`, `Account`
   (with §3.4's `bigint` balances), `Hold`.
4. §4.8 error classes, all extending 01's `AppError`, each carrying the stable `code` that
   §5's HTTP table maps 1:1 to a status. Nineteen of them; the table in §5 is the spec.
5. Module docstring recording §3.5's ambient-context contract.

**Gate:** `npm run verify` green. `@app/ledger` imports cleanly from a scratch file. Every
§4.8 code appears exactly once across the error classes — worth an actual test, since a
duplicated code silently maps two failures to one HTTP status.

### Stage B — migrations and the schema test

*TDD applies in its schema form:* write `ledger.schema.test.ts` first, watch it fail against
an empty schema, then write the SQL.

Migrations `0004`–`0007` under `infra/migrations/`, applied by 01's runner (idempotent,
checksum-guarded, safe under `Promise.all`):

- `shard_of()` — **`md5`, not `hashtext`.** The spec's reasoning is load-bearing: `hashtext`
  has no cross-major-version stability guarantee, and a shard key that changes value under a
  Postgres upgrade relocates every row's logical home at once.
- `accounts` + the four USD singletons seeded with deterministic ids
  (`acc_funding_clearing_usd`, …) so tests and migrations reference them without a lookup.
  `chk_accounts_no_overdraft` is the last line of defence and must use arithmetic *identical*
  to §6.3's assertion.
- `ledger_entries`, partitioned by month, `PRIMARY KEY (id, created_at)`,
  `signed_amount_cents` as a stored generated column — the database's own derivation of sign,
  so no caller can disagree.
- Both triggers, **attached differently and that difference is the trap**:
  `trg_ledger_entries_no_mutate` on the partitioned parent (Postgres clones it to every
  partition, including ones created years from now); `trg_balanced` is a *constraint* trigger,
  which is **not** cloned, so `create_ledger_partition` creates it per partition. A partition
  missing either is an append-only table that quietly is not one.
- `create_ledger_partition()`, seeding the current month plus three. **No `DEFAULT`
  partition** — running out must be a loud `INSERT` failure, not silent misfiling.
- `transactions`, `holds` (with `uq_holds_saga`, the line that makes 05's retry a lookup
  instead of a second reservation).
- Grants to `app_rw`; `REVOKE UPDATE, DELETE, TRUNCATE ON ledger_entries`.

**Gate:** §9.1's fourteen assertions green, including the `pg_trigger` walk over every
partition, the frozen `shard_of` test vector, and the `information_schema` scan proving no
`*_cents` column is anything but `bigint`.

### Stage C — `postEntries` and the concurrency proof

*Strict TDD.* This is the split's heart.

`postEntries(tx, { refId, legs })` in §6.3's exact statement order: assert
`tx.isolation === 'serializable'`; sort distinct account ids **in TypeScript**; one
`WHERE id = ANY($1) ORDER BY id FOR UPDATE`; the `refId` pre-check under the locks; the
in-transaction assertions against locked rows; one multi-row `INSERT`; one `UPDATE` per
account issued in the same sorted order, `RETURNING` the post-state; `enqueueEvent`.

Three things that are not obvious and must not be "simplified":

- **The solvency assertion is post-state `available >= 0`, not `available >= amount`.** Same
  arithmetic as `chk_accounts_no_overdraft` by construction, so the application check and the
  database constraint can never disagree about the edge case.
- **Sorted lock order is the entire deadlock story.** Sender-first ordering makes two
  opposite-direction transfers on a popular pair a `40P01` waiting to happen at 400 TPS.
- **Step 4 is in the same transaction as step 3.** Any design where a projector updates
  balances from the outbox has a window, and a window is drift.

Tests: §9.2's eight rejection cases, §9.3's concurrency suite, and the two that make it a
proof rather than a coincidence —

- `opposite-direction transfers on the same pair never deadlock`: 100 genuinely interleaved
  calls via `Promise.all`, all `200`, and the `pg_stat_database.deadlocks` delta is exactly
  `0`.
- **The negative control**: `postEntriesUnsorted`, a test-only double, same 100 pairs, and the
  test asserts **at least one `40P01` occurs**. If sorting were irrelevant this test would
  fail. Without it, the positive test proves nothing.
- `explain-lock-order`: parses `EXPLAIN` output and asserts `LockRows` sits above `Sort`. This
  is the tripwire for a future planner change, and §6.4 names the fallback (one locking
  `SELECT` per id in a TS loop) if it ever fires.

**Gate:** the drift check — per-account resum and whole-table `SUM(signed_amount_cents) = 0` —
runs after every concurrency test with **no tolerance band**. There is no rounding; every
value is an integer number of cents.

### Stage D — holds

*Strict TDD.* `placeHold` (2 pending legs), `settleHold` (4 legs, one `ref_id`, summing to
zero), `releaseHold` (2 released legs).

All three take `SELECT … FROM holds WHERE … FOR UPDATE` as their **first** statement and
branch on the state they find — 05 retries after timeouts it cannot distinguish from
failures. The resolving `refId` is derived (`ref_<holdId>_settle` / `_release`), so a caller
that has lost its bookkeeping still cannot post a resolution twice: the second attempt trips
`RefIdAlreadyPostedError` under the row lock.

The expiry sweeper: `FOR UPDATE SKIP LOCKED`, `LIMIT 100`, ordered by `expires_at`, **database
clock only** — a hold expiry compared against an app clock is a cross-host skew bug that
presents as money. Each id released in its own transaction. **Each tick wrapped in
`runWithContext`** (§3.5). A sweep releasing a live saga's hold is not an error; 05 gets
`HoldNotPendingError('released')` and compensates.

`expiresAt` must satisfy `now() < expiresAt <= now() + 7 days` so a caller's arithmetic bug
cannot park a user's money indefinitely.

**Gate:** §9.4, plus a concurrent `settleHold`-vs-sweeper test proving `SKIP LOCKED` and the
state check under `FOR UPDATE` are two independent nets.

### Stage E — accounts, reads, ports

`openAccount` (idempotent on `(kind, ownerId, currency)` — 03 calls it on KYC approval, 07 for
merchants), `getAccount`, `getBalance` (**materialized row on the primary, never a replica,
never Redis** — N6 makes this endpoint strongly consistent and a replica is by definition
not), `resumAccount` (ground truth, O(entries), for tests and 11's nightly job).

Ports:
- `RiskGate` + `allowAllRiskGate`, with the two rules 06 does not get to relax: **`assess()`
  is called before the transaction opens, never inside it** (holding account row locks across
  a network call converts a slow dependency into ledger-wide lock contention), and a **50 ms
  fail-closed deadline** → `503 risk_unavailable`.
- `WalletDirectory` over a `wallet_directory` view joining `accounts` to 01's `users`. One
  function wide, so 02 never selects from 03's tables.

**Gate:** §9.7 chart-of-accounts tests; `openAccount` proven idempotent under `Promise.all`;
a test that `allowAllRiskGate` is swapped at the composition root with no change inside 02.

### Stage F — HTTP surface and `services/ledger`

Three endpoints, thin: every handler is argument marshalling plus one call into `@app/ledger`.
`POST /v1/transfers` carries `idempotent()`; the other two do not.

The §5.1 status table is the specification — nineteen rows, each a test. Two worth calling out
because they encode a real API decision: `insufficient_funds` is **422, not 409**, because M3
already owns 409 for `request_still_processing`, and a client distinguishing "retry me" from
"never retry me" should not have to parse a body. `503 ledger_unavailable` is the
retries-exhausted case and is safe to retry **with the same key**.

`200` is also the replay status, returning the stored original response byte-for-byte —
`newAvailableBalanceCents` is a receipt, not a live balance.

QR (§6.8) is a payload contract, not a scanner: 02 defines and verifies
`wlt1.<b64url(payload)>.<b64url(HMAC-SHA256)>` and ships `mintP2pQr()` for tests.

**Gate:** §9.5/§9.6, including `GET /v1/wallets/me` proven **read-your-write consistent after
a 200 transfer**, and ten concurrent debits against a one-payment balance yielding exactly one
`200`.

### Stage G — drift, property test, DoD audit

`ensurePartitionRunway` + the `ledger_partition_runway_days` gauge alarmed below 14. The §6.10
drift SQL shipped and tested against. §9.8's property test: 500 random valid operations, then
five invariants — whole-table sum exactly `0`, every account's materialized pair equals its
resum, no `user_wallet`/`merchant_payout` ever negative at any point (verified by replaying
entries in `created_at` order), every `ref_id` group sums to zero, entry count monotonic.

Then §10's Definition of Done walked item by item from a clean checkout, each item's evidencing
command or test named in the final commit message — the discipline that made split 01's Stage J
find three real defects.

---

## 5. Testing posture

Vitest, integration against the **live Compose stack**, never mocks. Integration files are
`*.int.test.ts`; anything else is a unit test and never sees `.env`.

Non-negotiables carried from 01 and the manifest:

- **`Promise.all` with genuinely interleaved calls.** Sequential calls in a suggestive order
  prove nothing, and a `SERIALIZABLE` deadlock tested against a mock tests the mock.
- **Tests COMMIT for real.** There is no `withRollback` helper — an outer rolled-back
  transaction makes concurrency tests meaningless, because two connections cannot observe each
  other's contention inside one uncommitted transaction.
- **Every concurrency claim carries a negative control** where one exists. Stage C's unsorted
  double is the model.
- The connection budget is fixed: 8 workers × `DB_POOL_MAX=5`. Stage C's 100-way concurrency
  runs inside one worker's pool and must not assume otherwise.

---

## 6. Risks, ranked

| Risk | Why it bites | Mitigation |
|---|---|---|
| A partition ships without `trg_balanced` | Constraint triggers are not cloned to partitions. The table is append-only and balanced *except* on that month, and nothing says so | The `pg_trigger` walk in Stage B is a CI gate, not a spot check |
| `enqueueEvent` throws in the sweeper | No ambient context outside a request; `correlation_id` is `NOT NULL` | §3.5; `runWithContext` in Stage D, and the first sweeper test proves it |
| The `explain-lock-order` assumption silently breaks | A planner change puts `LockRows` below `Sort` and deadlocks return under load | The `EXPLAIN` test is the tripwire; §6.4's per-id fallback is pre-decided |
| `Money` throws on a singleton balance | `fee_revenue` only grows | §3.4 — `bigint` inside, `Money` at the boundary |
| Balance cache drifts | Any projector-based design has a window | Step 4 in the same transaction; drift check after every concurrency test, no tolerance band |
| 100-way concurrency exhausts the pool | 8×5 budget | Keep Stage C's fan-out inside one worker; if it needs more, change the budget deliberately in `vitest.config.ts`, both numbers together |

---

## 7. Deviations from the spec, recorded

1. **`getBalanceTx` not implemented** (§4.5) — §11 Q2, YAGNI. See §3.2.
2. **`Account.balanceCents` / `pendingCents` are `bigint`, not `Money`** (§4.2, §4.7) — see
   §3.4. `Money` stays on user-facing amounts.
3. **`Tx` gains `isolation`** — an additive change to 01, not to 02. See §3.1.
4. **§4.1's import block is wrong** and is corrected by spec §12.1; this plan uses the real
   five-package surface throughout.
5. **§6.11's "no ambient async-local state" is narrowed** to "none of 02's own invention" —
   see §3.5. Recorded as an obligation on split 12.

---

## 8. Definition of done for the plan itself

The plan is discharged when §10's twenty checkboxes are each backed by a named test or
command, walked from a clean checkout, with the evidence list in the closing commit — and when
the two claims that make this split worth building are proven rather than asserted:
**the whole-table sum is exactly zero**, and **the negative control deadlocks.**
