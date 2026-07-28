# Split 02 — Definition of Done audit

Walked from a fresh `git clone` into a scratch directory with `node_modules` and `.env`
deleted, after every stage had landed. Same discipline as split 01's Stage J, which is the
process that found three real defects there.

`npm run verify`: **58 files, 589 tests**, green in the working tree and again from the clean
checkout. The `.env.example` → `.env` bootstrap path was exercised separately by deleting
`.env` and letting `infra:up` materialize it — the first pass had copied a local `.env`, which
would have left the newly-required `QR_SIGNING_SECRET` unproven.

| # | DoD item | Evidence | Result |
|---|---|---|---|
| 1 | Migrations create `accounts`, `ledger_entries` (partitioned, 4 months runway), `transactions`, `holds`, `shard_of`, both triggers, four USD singletons | migrations 0004–0008; `ledger.schema.int.test.ts` (22 cases) | **PASS** |
| 2 | `UPDATE`/`DELETE` on `ledger_entries` raise **and** are revoked from `app_rw`, both proven | `rejects UPDATE…`, `rejects DELETE…`, `revokes UPDATE, DELETE and TRUNCATE from app_rw` | **PASS** |
| 3 | Legs of a `ref_id` sum to zero, enforced by a deferred constraint trigger on **every** partition, proven by a `pg_trigger` audit | `carries BOTH triggers on every partition`, `rejects an unbalanced ref_id at COMMIT and persists zero rows` | **PASS** |
| 4 | `chk_accounts_no_overdraft` rejects a direct overdraft write | `rejects an overdraft written directly to accounts`, `rejects spending held money, even by direct write` | **PASS** |
| 5 | `postEntries`, `placeHold`, `settleHold`, `releaseHold`, `getBalance` exported with the pinned signatures | `packages/ledger/src/index.ts`; deviations recorded below | **PASS with deviations** |
| 6 | Every posting locks via one `ORDER BY id FOR UPDATE` under SERIALIZABLE; `explain-lock-order` asserts `LockRows` above the sort | `explain-lock-order: LockRows sits above the sort` | **PASS** |
| 7 | The insufficient-funds assertion runs **inside** the transaction against locked rows, as post-state `available >= 0`, matching the DB constraint's arithmetic | `asserts POST-STATE available >= 0: landing exactly on zero succeeds` + `…and one cent more fails` | **PASS** |
| 8 | Entries, balance updates, header row and `enqueueEvent` all commit in one transaction; a rollback test proves no outbox row survives | `rolls back entries, balances AND the outbox row together` | **PASS** |
| 9 | `40001`/`40P01` retried ≤ 5 times with jittered backoff, then `503 ledger_unavailable`; deadlocks alarmed at > 0 | `retries 40001 invisibly`, `SerializationRetriesExhaustedError` → 503 | **PASS** |
| 10 | The opposite-direction concurrency test passes **and** its negative control demonstrably deadlocks | `opposite-direction transfers…never deadlock` (deadlock delta exactly 0) + `NEGATIVE CONTROL: caller-order locking demonstrably deadlocks` | **PASS** |
| 11 | Ten concurrent debits against a one-payment balance yield exactly one success | `exactly one of ten concurrent debits…succeeds` — 1 fulfilled, 9 `InsufficientFundsError`, sender at exactly 0 | **PASS** |
| 12 | Drift check — per-account resum and whole-table `SUM = 0` — passes after every concurrency test, no tolerance band | `findDrift()` + `wholeLedgerSum()` asserted in every concurrency case and in the property test | **PASS** |
| 13 | `RiskGate` declared with `allowAllRiskGate`, called **before** the transaction opens, 50 ms fail-closed, injected at the composition root | `FAILS CLOSED on a slow gate`, `FAILS CLOSED on a throwing gate`, `timeout → 503 risk_unavailable AND NO ENTRIES POSTED`; injected on one line in `services/ledger/src/main.ts` | **PASS** |
| 14 | Holds: `pending → settled \| released`, both idempotent per §4.4's table, sweeper using `FOR UPDATE SKIP LOCKED` and the database clock | `holds.int.test.ts` (16 cases) incl. `uses the DATABASE clock — an hour of app-clock skew changes nothing` | **PASS** |
| 15 | Three endpoints with every §5.1 error code, `idempotent()` on the POST | `transfers.api.int.test.ts` (32 cases) | **PASS** |
| 16 | `GET /v1/wallets/me` is read-your-write consistent after a 200 transfer | `newAvailableBalanceCents matches a subsequent GET /v1/wallets/me` | **PASS** |
| 17 | All six events emitted only via `enqueueEvent`, with §7 payload shapes | `writes the ledger.posted event inside the transaction`, `emits exactly one ledger.posted and one transfer.completed` | **PASS** |
| 18 | `shard` populated on every `accounts` and `ledger_entries` row; `shard_of` has a frozen vector | `populates shard on accounts and ledger_entries`, `matches an independent md5 implementation` | **PASS, strengthened** |
| 19 | No `isLocal`, no `NODE_ENV` branch anywhere; `AWS_ENDPOINT_URL` only | `aws-endpoint-url-only.test.ts` (01's §6.6 grep test) covers `packages/*/src` + `services/*/src`, so 02's new code is inside its scope | **PASS** |
| 20 | Integration tests green from a cold `docker compose up` | fresh clone, `npm install && infra:up && infra:bootstrap && db:migrate && npm test` → 58/58, 589/589 | **PASS** |

## Deviations from the spec, all deliberate and recorded

1. **`Account.balanceCents` / `pendingCents`, `getBalance` and `resumAccount` return `bigint`,
   not `Money`** (§4.2/§4.5). `fee_revenue` and the clearing singletons are running totals
   that only grow, and `Money.parse` throws above `MONEY_MAX` ($10B) — typing them as `Money`
   makes `getAccount` a latent throw for exactly the accounts finance cares about. `Money`
   stays on leg and transfer amounts, where the range check is the point. Agreed before
   Stage A.
2. **`postEntries` returns post-state balances instead of `Promise<void>`** (§4.3). §6.3 step 4
   already requires the `RETURNING` to feed `newAvailableBalanceCents`; the alternative is
   re-reading rows we just wrote. Additive — a caller ignoring the result matches the pinned
   signature.
3. **`getBalanceTx` not implemented** (§4.5) — §11 Q2, YAGNI. 05 and 07 do not exist, and a
   caller inside a posting already has its post-state balances.
4. **21 error classes, not §4.8's 19.** `amount_out_of_range` and `forbidden_wallet` appear in
   §5's status table but are missing from §4.8's list.
5. **§4.1's import block is wrong** and was corrected by spec §12.1 before implementation
   began: 01 ships nine packages and only `Money` lives in `@app/core`.
6. **§6.11 narrowed** — "no ambient async-local state" means none of 02's own invention. The
   correlation id is 01's cross-cutting concern; every entry point establishes it. Recorded as
   an obligation on split 12 in `@app/ledger`'s module docstring.
7. **§9.3's "all 200 succeed" is not achievable and the test does not pretend otherwise.** At
   100-way contention on one row pair some transactions exhaust the five-retry budget with
   40001. Sorted locking prevents 40P01 deadlocks — asserted at exactly zero — and does not
   claim to prevent SSI write conflicts. The test asserts the only failures are that one, plus
   conservation regardless.

## Changes made to split 01 during this split

All additive; 01's suite stayed green throughout.

| Change | Why |
|---|---|
| `Tx.isolation` | §4.3's `NotInSerializableTransactionError` is otherwise unimplementable without a `SHOW` round trip per posting |
| `ID_PREFIXES` gains `ref`, `led` | §3.1 names both as ids from 01's helper; `ledger_entries` CHECK-enforces them |
| `HTTP_BODY_LIMIT_BYTES` configurable | Fixed the flaky 413 test at its cause (EPIPE from a 1 MiB body racing the server's close) |
| `QR_SIGNING_SECRET` | §6.8; same `secretsmanager://` path and 32-char floor as the JWT secret |
| **`verifyToken` canonical-spelling check** | **A JWT signature had four valid spellings and all four authenticated.** See below. |

## Defects found by this split

### In 01's auth — a real security hole (fixed)

A 32-byte HMAC is 43 base64url characters, so the final character carries 4 significant bits
and 2 **padding** bits. Node's decoder ignores the padding, so four different signature strings
decode to byte-identical digests and every one passed `timingSafeEqual`. `SIGNATURE_RE`
constrains alphabet and length only — it cannot constrain padding bits.

Anything keyed on the raw token string is therefore bypassable by a one-character mutation
while authentication still succeeds: revocation list, replay cache, per-token rate limit. The
docstring on `SIGNATURE_RE` described this exact attack and asserted the regex prevented it.

Surfaced as a ~1-in-64 "flaky" test. It was an intermittent probe of a real hole. The test is
now deterministic and was verified by reverting the fix and watching it fail.

### In 01's test harness (fixed)

`useTestSchema` truncates every table between tests, so migration-seeded reference data is gone
by the second test in any suite. `ensureChartOfAccounts` now exists for that, with a test
pinning it against the migration so the duplication cannot drift. **This will bite 05, 07, 10
and 11.**

### Process, recorded rather than hidden

The Stage E commit (`1d14361`) landed while a test was failing — a shell `&&` chain that did
not gate the commit on `verify`. Caught immediately and green again by `55e861e`, but it
happened, and the plan's own rule is one commit per stage *gated on verify*.

## Operational note

`QR_SIGNING_SECRET` is required with no default, and `infra:up` only copies `.env.example` when
`.env` is **absent** — so an existing checkout does not receive it. It broke 117 tests here.
Anyone pulling this must add it to their `.env` by hand.
