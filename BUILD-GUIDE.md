# Build Guide — Digital Wallet

How to get this repository running from a cold clone, how to work through it split by split,
and what each piece is actually teaching you.

Read [`requirements.md`](requirements.md) for *what* is being built and
[`project-manifest.md`](project-manifest.md) for the locked stack and cross-split contracts.
This guide is the operational layer: commands, order, and the reasoning behind both.

---

## 0. What you are building

A **custodial fiat wallet** — the Venmo / Cash App shape. A double-entry ledger that never
loses a cent, wrapped in an API that makes transfers feel instant.

The system answers one question, continuously and provably: **whose money is this, right
now?** Everything else exists to get a request to that ledger correctly, exactly once, and
to tell the user what happened.

Sixteen splits, built in dependency order: the thirteen of v1, then card issuing (14), card
network settlement (15) and card chargebacks (16), the first three v2 splits. Backend and API
only — no mobile or web client.

---

## 1. Prerequisites

| Requirement | Why |
|---|---|
| **Node ≥ 24.12** | The project has **no build step**. Node strips TypeScript types natively (`--experimental-strip-types`). No `tsc` output, no bundler, no `dist/`. |
| **Docker** with ~4 GB available to the VM | Four containers: Postgres, LocalStack, Redis, OpenSearch. OpenSearch alone reserves 512 MB heap. |
| **npm** (ships with Node) | Workspaces are used for `packages/*` and `services/*`. No pnpm/yarn. |

Check your Node version first — this is the single most common setup failure:

```bash
node --version   # must be v24.12 or newer
```

Nothing else is needed. No global CLIs, no AWS account, no credentials. Every AWS service is
LocalStack, and the only switch between local and cloud is the `AWS_ENDPOINT_URL` environment
variable — there is no `isLocal` flag and no `NODE_ENV` branching anywhere in the codebase
(this is lint-enforced).

---

## 2. First-run setup

Five commands, in this order. Each one is idempotent — re-running is safe.

### Step 1 — Install dependencies

```bash
npm install
```

Installs the whole workspace. `packages/*` are the logic libraries (`@app/core`, `@app/ledger`,
…), `services/*` are thin process entry points. They resolve to each other by name via npm
workspaces, so `import { Money } from '@app/core'` works with no path mapping.

### Step 2 — Start the infrastructure

```bash
npm run infra:up
```

This copies `.env.example` to `.env` if you don't have one, then runs
`docker compose up -d --wait`. It never edits an existing `.env`: when a later change adds a required
variable, startup fails naming it, and you copy that line from `.env.example` by hand. The `--wait` matters: it blocks until every container reports
*healthy*, not merely *started*.

Four containers come up on **deliberately non-default ports**, so a Postgres or Redis already
running natively on your machine will not collide:

| Service | Port | Purpose |
|---|---|---|
| Postgres 16 | `55433` | The ledger. The Aurora PostgreSQL stand-in. |
| LocalStack | `54567` | DynamoDB, SQS, SNS, EventBridge, S3, KMS |
| Redis | `56380` | Cache and locks (used heavily by split 12) |
| OpenSearch | `59201` | Transaction history search (split 09) |

### Step 3 — Run the migrations

```bash
npm run db:migrate
```

Applies `infra/migrations/0001` through `0034` in order. These are **plain SQL files**, not an
ORM's generated output — the ledger's core mechanism is fixed-order `SELECT … FOR UPDATE`
under `SERIALIZABLE`, and hiding that behind an ORM escape hatch would obscure the one part
that must stay legible.

The runner records each file with a checksum in `schema_migrations`. Editing an
already-applied migration is therefore a deliberate act: you must delete its row and drop
the objects it created before re-running.

### Step 4 — Bootstrap the AWS resources

```bash
npm run infra:bootstrap
```

Creates the LocalStack resources the integration tests assume exist: the `IdempotencyKeys`
DynamoDB table (with TTL), the `wallet-events` EventBridge bus, the KMS key and S3 bucket for
KYC documents, the settlement-files bucket, and the two hot-write FIFO queues. Services and
tests create their other queues and event rules themselves.

This must run *after* compose is healthy and is separate from migrations for a subtle reason
documented in the script itself: LocalStack answers `PutEvents` against a **nonexistent** bus
with `FailedEntryCount: 0`. A test running before the bus existed would mark outbox rows as
published while publishing nothing — green tests, zero delivery.

### Step 5 — Verify

```bash
npm run verify
```

The full gate: typecheck → lint → smoke → the entire test suite → coverage audit. Expect
**159 test files, 1481 tests**, and an exit code of `0`.

This takes a few minutes. The integration tests run against the live Compose stack — there
are no mocks for infrastructure anywhere in this project. A test that passes here passes
against real Postgres semantics, real SQS delivery behavior, and real LocalStack quirks.

---

## 3. Confirming it actually works

```bash
# The stack is healthy
docker compose -f infra/compose.yaml ps

# The schema is at 34 migrations
docker exec wallet-postgres-1 psql -U wallet -d wallet -c \
  "SELECT count(*) FROM schema_migrations"

# Run just the fast unit tests
npm run test:unit

# Run one split's integration suite
npx vitest run --project integration packages/ledger
```

To run a service:

```bash
npm run start:api        # the main HTTP edge
npm run start:ledger     # ledger write path
npm run start:ops        # split 13's observability service
```

---

## 4. The build order

The splits form a dependency graph, not a straight line. Build in this order; the parallel
groups can genuinely be worked concurrently.

```
01-foundation
  ├─▶ 02-ledger-core ─┬─▶ 08-requests-split-bill
  │                   ├─▶ 09-read-side
  │                   └─▶ 12-hot-accounts
  ├─▶ 03-identity-kyc ──▶ 04-funding-sources
  └─▶ 06-risk-fraud

02 + 04 + 06 ─▶ 05-external-money-movement ─▶ 07-merchant-payments
                                                    │
                             05 + 07 ───────────────┼─▶ 10-disputes-support-ops
                        04 + 05 + 07 ───────────────┴─▶ 11-reconciliation

01–12 ─▶ 13-observability-audit

01 + 02 + 03 + 04 + 06 + 10 + 13 ─▶ 14-card-issuing        (v2)
                    02 + 11 + 14 ─▶ 15-card-settlement     (v2)
                    10 + 14 + 15 ─▶ 16-card-chargebacks    (v2)
```

| # | Split | The one idea it teaches |
|---|---|---|
| **01** | `foundation` | A transaction boundary that retries serialization failures correctly and reports honestly when a commit outcome is *unknown*. Plus the idempotency protocol a concurrent retry cannot defeat, and a transactional outbox that cannot escape its transaction. |
| **02** | `ledger-core` | Double-entry as a database constraint, not a convention. Balanced legs enforced at COMMIT, immutable entries, and fixed-order `FOR UPDATE` under `SERIALIZABLE` as the *only* correctness mechanism. |
| **03** | `identity-kyc` | A hard gate: no funds move until KYC is approved. Interfaces (`KycProvider`, `SanctionsScreener`) with both Log and Simulated implementations, so the flow is testable without a vendor. |
| **04** | `funding-sources` | PCI scope minimization made concrete — a schema test that proves **no column in the database can hold a card number**. Rails as drivable simulators. |
| **05** | `external-money-movement` | The saga. Two-phase commit across an organizational boundary is not on offer, so: reserve hold → call rail → confirm or compensate, with every step and every compensation idempotent. |
| **06** | `risk-fraud` | Risk at two speeds — a synchronous rules engine under a hard 50 ms budget in the write path, and an async scorer off ledger events. Fail-open is a deliberate, counted decision. |
| **07** | `merchant-payments` | Three-leg entries (payer, merchant, fee) that still sum to zero per `ref_id`. Payment intents and merchant payout batches. |
| **08** | `requests-split-bill` | A lifecycle state machine (`pending → accepted / declined / expired`) where the *gate* is correct even if the sweeper never runs. |
| **09** | `read-side` | Eventual consistency with a stated contract: strong on the ledger, seconds of lag in search — and an executable test asserting *how many* seconds. |
| **10** | `disputes-support-ops` | Corrections as new reversing entries carrying a reference to what they reverse. Nothing is ever deleted or edited. Four-eyes on high-value reversals. |
| **11** | `reconciliation` | Ingesting the outside world's settlement files, matching against `pending_settlement`, and being **re-runnable against the same file twice** with byte-identical results. |
| **12** | `hot-accounts` | The contention pattern sharding does not fix — one account taking thousands of writes. SQS FIFO per-account serialization above an already-correct write path. |
| **13** | `observability-audit` | Correlation IDs across every hop, an immutable audit store *independent of* the ledger table, a degradation ladder enforced twice, and a coverage audit that fails the build. |
| **14** | `card-issuing` *(v2)* | A card authorization is a decision made in milliseconds, then honoured for days: a hold placed under the wallet's own sorted lock, and clearings treated as obligations that always post — a shortfall goes to `suspense`, never to a decline. |
| **15** | `card-settlement` *(v2)* | Proving the network paid what the ledger says. A third rail on split 11's pipeline, matched on `network_txn_id`: each line settles `card_settlement` into `payout_clearing` with interchange booked as revenue, and any gap parks in suspense, so a file's cash legs always equal its declared net. |
| **16** | `card-chargebacks` *(v2)* | A network call that cannot sit inside a transaction. The chargeback is filed through the processor between two transactions, so `approved` is a durable state that a tick re-drives under the same idempotency key until the posting lands exactly once. The amount is capped by what the merchant already refunded, and the reversal is a new network movement, never an edit. |

---

## 5. How to work a single split

Every split in this repo follows the same loop. It is worth internalizing, because it is the
loop that keeps a system this size honest.

1. **Read the spec** — `NN-name/spec.md`. It cites requirement IDs (`F*`, `N*`, `M*`) and
   names its dependencies and consumers explicitly.
2. **Read the split before it.** Conventions are inherited, not reinvented. Check how the
   previous split named things, structured tests, and handled errors.
3. **Write `plan.md`** — record the decisions *and their reasoning* as numbered entries
   (D1, D2, …). When a later review asks "why is it like this," the answer is written down.
4. **Build test-first.** Integration tests run against the live stack with per-suite Postgres
   schemas, so suites are isolated and can run in parallel.
5. **Review your own diff** critically — correctness, concurrency, security, data integrity,
   operability, test quality. Fix what you find before anyone else reads it.
6. **Write the DoD audit** — `NN-name/reviews/dod-audit.md`. Walk every Definition-of-Done
   item and record the artifact that discharges it. If something is *not* done, say so
   plainly. "Met with bounds" is only honest when the bounds are stated.
7. **`npm run verify`** with an **unmasked exit code**, then commit.

That last point is not pedantry. Writing `npm run verify; echo "done"` masks the exit code —
the shell reports success regardless of what the tests did. Let the command's real exit code
surface.

---

## 6. What you will actually learn

### The money-specific skills

**Double-entry as an enforced invariant.** Not "we're careful to write two rows" — a database
constraint that rejects an unbalanced `ref_id` at COMMIT. You will write a test that tries to
persist a broken posting and proves zero rows survive.

**Integer cents, one definition.** `Money` is an integer-cents type defined exactly once in
`@app/core`. Floats never touch money. This sounds obvious until you see how many places would
happily accept a `number`.

**Idempotency that survives concurrency.** The easy case is a retry arriving after the first
attempt finished. The hard case — the one split 01 solves — is a retry arriving *while the
first attempt is still inside its transaction*. There is a test that runs this race 50 times
consecutively (`npm run test:m3`).

**Sagas over distributed transactions.** You cannot hold a database transaction open across an
ACH network call. So: reserve a hold, call the rail, then confirm or compensate — with state in
Postgres and every step replayable.

**Corrections without mutation.** A refund, a reversal, a chargeback, and a reconciliation fix
are all the same shape: new balanced entries referencing what they reverse. History stays
intact and auditable.

**Reconciliation as a first-class job.** Your ledger and the bank's records drift constantly and
legitimately. Detecting drift, queueing breaks for humans, and being safely re-runnable is a
core competency, not an afterthought.

### The transferable engineering skills

**Concurrency you can actually reason about.** Fixed-order locking to prevent deadlocks,
`SERIALIZABLE` isolation with correct 40001 retry handling, and — crucially — knowing the
difference between a retry that is safe and one that silently double-posts.

**Testing against real infrastructure.** Every integration test here hits real Postgres, real
SQS, real Redis. You learn that LocalStack reorders FIFO messages under load, that Postgres
reports "tuple concurrently updated" when two migrations race on the catalog, and that a
container clock can drift far enough to break time-based assertions. Mocks teach you none of
this.

**Least-privilege database roles.** Split 13's audit store is written *only* by
`SECURITY DEFINER` triggers. The application role holds no privilege on it at all — there is a
test that connects as the app role and asserts a `42501` permission error. Security proven by
construction, not by intention.

**Failure-mode thinking.** Every non-trivial decision in this codebase carries a comment
explaining what breaks if you do it the other way. That habit — writing down the failure the
code is preventing — is the single most valuable thing to carry out of this project.

**Honest verification.** Unmasked exit codes, negative controls that prove a test *can* fail,
and audits that distinguish "done" from "done with stated bounds" from "not done." A green
test suite that cannot fail is worse than no test suite, because it lies with authority.

---

## 7. Troubleshooting

These are real failures encountered building this repo, with their real fixes.

**OpenSearch container dies (exit 137).** It was OOM-killed — 137 means SIGKILL. The Docker VM
needs headroom beyond OpenSearch's 512 MB heap. Recover and reduce test parallelism:

```bash
docker compose -f infra/compose.yaml up -d --wait
VITEST_MAX_WORKERS=4 npm run verify
```

Use the environment variable, not `npm run verify -- --maxWorkers=4`: `verify` is a chain of
five scripts, so `--` appends the flag to the *last* one (`coverage:audit`, which ignores it)
and vitest never sees it. `VITEST_MAX_WORKERS` is read by `vitest.config.ts` and defaults to
8. CI sets it to 4 for the same reason — a 4-vCPU runner.

**Time-based tests fail inexplicably** (history search returns empty, expiry gates don't
trigger). The Docker VM's clock has drifted ahead of the host. Production code compares host
`Date.now()` against database-written timestamps, so >1 s of skew breaks those comparisons
silently — no errors, just wrong answers. Check it:

```bash
h1=$(python3 -c "import time; print(time.time())")
v=$(docker exec wallet-postgres-1 psql -U wallet -d wallet -tAc "SELECT extract(epoch from clock_timestamp())")
python3 -c "print('drift ms:', round(($v - $h1)*1000))"
```

If it exceeds a few hundred ms, fix the VM's system clock **and** its RTC together — on Colima
a restore loop re-asserts the RTC, so setting system time alone decays within a minute.

**A queue-ordering test fails once, then passes in isolation.** LocalStack reorders FIFO
messages under parallel load. Re-run the suite alone to confirm before assuming a regression.

**A migration fails with "tuple concurrently updated."** Two suites raced on a global catalog
object. The migrations that touch global state take a `pg_advisory_xact_lock` as their first
statement for exactly this reason.

**Tests can't find tables.** Integration suites use per-suite schemas with a modified
`search_path`. If you added a table, confirm the migration ran and that one-row config tables
are re-seeded in `beforeEach` — the harness truncates everything between tests.

---

## 8. Command reference

```bash
npm install                  # install the workspace
npm run infra:up             # start Postgres, LocalStack, Redis, OpenSearch (waits for healthy)
npm run infra:down           # stop the stack
npm run db:migrate           # apply infra/migrations/*.sql in order
npm run infra:bootstrap      # create LocalStack resources (DynamoDB table, event bus, KMS key, buckets, FIFO queues)

npm run verify               # typecheck + lint + smoke + all tests + coverage audit
npm test                     # full suite only
npm run test:unit            # fast, no infrastructure needed
npm run test:int             # integration only (needs the stack up)
npm run test:m3              # the idempotency race, 50 consecutive runs
npm run typecheck            # tsc --noEmit
npm run lint                 # eslint

npm run start:api            # HTTP edge
npm run start:ledger         # ledger write path
npm run start:ops            # observability service (split 13)
```

Run a single suite:

```bash
npx vitest run --project integration packages/ledger/test/post-entries.int.test.ts
```

---

## 9. Where to start reading the code

If you want to understand the system rather than just run it, read in this order:

1. **`packages/core/src/money.ts`** — the one definition of money.
2. **`packages/db/src/with-transaction.ts`** — `withTransaction`, the retry loop, and the
   unknown-commit-outcome case.
3. **`infra/migrations/0006_ledger_entries.sql`** — double-entry enforced in SQL.
4. **`packages/ledger/src/post-entries.ts`** — the write path everything else calls.
5. **`packages/idempotency/src/`** — M3, the concurrent-retry protocol.
6. **`packages/money-movement/src/decide.ts`** — the saga state machine as a pure function.
7. **`infra/migrations/0019_audit_ledger_mutations.sql`** — an audit store the application
   cannot write to.

Each of those files carries comments explaining not what the code does, but what breaks if it
is done differently. That is where the real content is.
