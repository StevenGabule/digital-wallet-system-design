# Digital Wallet — a custodial fiat ledger

[![verify](https://github.com/StevenGabule/digital-wallet-system-design/actions/workflows/verify.yml/badge.svg)](https://github.com/StevenGabule/digital-wallet-system-design/actions/workflows/verify.yml)

The Venmo / Cash App shape, built backend-first: a double-entry ledger that never loses a
cent, wrapped in an API that makes transfers feel instant. The system answers one question,
continuously and provably — **whose money is this, right now?**

Backend and API only. No mobile or web client.

---

## State

| | |
|---|---|
| Splits | **16 / 16** closed — the thirteen of v1, plus card issuing (14), card settlement (15) and card chargebacks (16), the first three v2 splits |
| Requirements | **44 / 44** discharged, **0 gaps** — each mapped to a named passing test in [`infra/coverage/requirements.yaml`](infra/coverage/requirements.yaml) |
| Tests | **1481 passing** across 159 files — 37.6k lines of source against 31.2k lines of test |
| Gate | `npm run verify` → typecheck + lint + smoke + full suite + coverage audit, exit 0 |

Integration tests run against the live Docker stack. There are no mocks for infrastructure
anywhere in this project — a test that passes here passed against real Postgres isolation
semantics, real SQS delivery behavior, and real LocalStack quirks.

## Stack

TypeScript `strict` ESM with **no build step** — Node strips types natively, so there is no
`tsc` output, no bundler, no `dist/`. Postgres 16 (the Aurora stand-in) over raw `pg` and
plain SQL migrations. Fastify at the edge, deliberately thin. AWS SDK v3 against LocalStack
for DynamoDB, SQS, SNS, EventBridge, S3 and KMS. Redis, OpenSearch, Vitest.

The only switch between local and cloud is `AWS_ENDPOINT_URL`. There is no `isLocal` flag and
no `NODE_ENV` branching — that is lint-enforced, not a convention.

## Quickstart

Needs Node ≥ 24.12 and Docker with ~4 GB available.

```bash
npm install
npm run infra:up          # Postgres, LocalStack, Redis, OpenSearch — waits for healthy
npm run db:migrate        # 34 SQL migrations, checksummed
npm run infra:bootstrap   # DynamoDB table, event bus, KMS key, buckets, FIFO queues
npm run verify            # the full gate
```

Four containers come up on deliberately non-default ports (`55433` Postgres, `54567`
LocalStack, `56380` Redis, `59201` OpenSearch) so a native Postgres or Redis on the same
machine does not collide.

[`BUILD-GUIDE.md`](BUILD-GUIDE.md) has the full setup path, the per-split build order, the
command reference, and a troubleshooting section written from real failures.

New to Docker or to this kind of setup? Open [`docs/guide/index.html`](docs/guide/index.html) in a
browser. It walks through every step with the expected output, documents each route with its
payload, and includes the application overview as a PDF.

## Documents

| | |
|---|---|
| [`requirements.md`](requirements.md) | **What** is being built — F1–F15, N1–N10, M1–M9, and the X1–X10 exclusions with reasons |
| [`project-manifest.md`](project-manifest.md) | The locked stack, the ten non-negotiables, the dependency graph, and §9's cross-split contract resolutions. Binding |
| [`BUILD-GUIDE.md`](BUILD-GUIDE.md) | How to run it, how to work a split, and what each split teaches |
| [`docs/guide/`](docs/guide/index.html) | The step-by-step guide: Docker, setup and configuration, API basics, every route with its payload, testing, packages, and the [application overview (PDF)](docs/guide/digital-wallet-overview.pdf) |
| `NN-*/plan.md` | Per-split decisions as numbered entries, each with its reasoning |
| `NN-*/reviews/dod-audit.md` | Per-split Definition-of-Done audit — every item, and the artifact that discharges it |

## The interesting parts

Read in this order:

1. [`packages/core/src/money.ts`](packages/core/src/money.ts) — integer cents, one definition, never a float.
2. [`packages/db/src/with-transaction.ts`](packages/db/src/with-transaction.ts) — the retry loop, and the case where a commit's outcome is genuinely *unknown*.
3. [`infra/migrations/0006_ledger_entries.sql`](infra/migrations/0006_ledger_entries.sql) — double-entry as a deferred constraint trigger. An unbalanced `ref_id` is rejected at COMMIT.
4. [`packages/ledger/src/post-entries.ts`](packages/ledger/src/post-entries.ts) — fixed-order `SELECT … FOR UPDATE` under `SERIALIZABLE`, the write path everything else calls.
5. [`packages/idempotency/src/`](packages/idempotency/src/) — the retry that arrives *while the first attempt is still inside its transaction*. `npm run test:m3` runs that race 50 times consecutively.
6. [`packages/money-movement/src/decide.ts`](packages/money-movement/src/decide.ts) — the saga as a pure function: reserve hold → call rail → confirm or compensate.
7. [`infra/migrations/0019_audit_ledger_mutations.sql`](infra/migrations/0019_audit_ledger_mutations.sql) — an audit store the application role holds no privilege on. Written only by `SECURITY DEFINER` triggers, proven by a test that connects as the app role and asserts `42501`.
8. [`packages/cards/src/network.ts`](packages/cards/src/network.ts) — a card authorization decided inside the wallet's own lock, as a hold for exactly what the network may later capture; clearings are obligations that always post, with any shortfall fronted by `suspense`.

Every non-trivial decision in this codebase carries a comment explaining what breaks if you
do it the other way. That is where the real content is.
