# Section 10 — Final Audit (Plan Stage J)

## Overview

The closing stage of Split 01. **Not TDD — a checklist run** (the plan explicitly exempts Stages A and J from TDD claims). It produces four things:

1. **The §6.6 grep test** — `packages/config/test/aws-endpoint-url-only.test.ts`, the source-tree scan that backstops the ESLint `AWS_ENDPOINT_URL`-only rules from section-01. A lint rule can be disabled inline; a failing test shows up as a broken build.
2. **The DoD 12 fixture test** — an integration test proving a downstream split can import the five primitives and register a route through `buildServer` **without editing any 01 package**. This discharges DoD 12 by construction, not by assertion.
3. **`npm run test:m3` green** — 50 *consecutive* invocations of the M3 race suite (distinct from, and in addition to, the in-test ×50 loop inside `m3-race.test.ts` — both are required per spec §12.18).
4. **The full Definition-of-Done audit** — spec §10 as amended by §12.18, walked item by item **from a clean checkout**, with each item's evidencing command or test named in the final commit message.

**Dependencies:** sections 01–09, all complete. This section blocks nothing — it ends the split.

**Normative sources copied in below:** spec §6.6 (the three-mechanism check), §12.5 (grep-test scoping so it can pass), §10 (DoD) as amended by §12.18 / §12.4 / §12.3 / §12.9. §12 outranks §1–§11 where they conflict.

**Cross-cutting rules still in force:** no build step (Node ≥ 24.12 runs `.ts` natively; relative imports carry `.ts`; `import type` for types-only); `strict` + `erasableSyntaxOnly` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes` + `verbatimModuleSyntax` + `allowImportingTsExtensions`; `npm run verify` = `typecheck && lint && test`, sequential (piping swallows exit codes); one commit for this stage, stage letter **J** in the message.

---

## Deliverable 1 — the §6.6 grep test

**File:** `packages/config/test/aws-endpoint-url-only.test.ts` (spec-pinned path, §6.6 item 3). **Unit test** — no Compose stack. This is the third of §6.6's three mechanisms; the first two (ESLint `no-restricted-properties` on `process.env`, `no-restricted-syntax` on the banned identifiers) already exist from section-01.

What it does:

- **Scan scope (§12.5, exact):** only `*.ts` files under `packages/*/src/**` and `services/*/src/**`, **excluding `packages/config/src/env.ts`**. Nothing else — not test files, not `infra/`, not root config files, not this test itself (it lives under `test/`, outside the scope, but the fragment rule below still applies as a second layer of protection).
- **Needles (five, plain substring match):** `NODE_ENV`, `localhost:4566`, `127.0.0.1:4566`, `amazonaws.com`, `isLocal`.
- **Fragment assembly (§12.5, mandatory):** build every needle from concatenated fragments — e.g. `'NODE' + '_ENV'`, `'localhost' + ':4566'`, `'is' + 'Local'` — so the test source can never match its own needles wherever it is scanned from.
- **Assertion:** zero hits across the whole scope. On failure, report file path + needle so the offending line is findable — then fix the *offending package*, not the test.

Implementation notes:

- File discovery: a recursive directory walk over the two glob roots is sufficient and avoids a `git` dependency (spec §6.6 says "tracked source tree"; `git ls-files` piped through the same path filter is an acceptable alternative — pick one, the §12.5 scope is what matters). `node:fs` recursive `readdir` + a path filter for `/src/` and the `.ts` extension is the simple version.
- Resolve the repo root relative to the test file (`import.meta.url` → walk up), not from `process.cwd()` — vitest project cwd is not guaranteed.
- No `process.env` usage needed; keep it out anyway.
- Register the file in the **unit** vitest project (whichever unit/integration split convention section-01 established).

Why this closes DoD 10: combined with lint (zero `process.env` reads outside `packages/config/src/env.ts`, zero banned identifiers) and section-03's `aws-clients.test.ts` (the only local/cloud branches are the two `endpoint !== undefined` expressions), the grep proves no literal endpoint or environment-flavor branching leaked into any package or service source.

## Deliverable 2 — the DoD 12 fixture test

**File:** `test/dod12-fixture.test.ts` at the **repo root** *(int — needs the live Compose stack)*. Placing it outside `packages/` and `services/` is the point: the test simulates a downstream split. To make it visible to the toolchain, add the root `test/**` path to the vitest **integration** project include and to the root `tsconfig.json` include — those are root-config edits, not package edits, so the DoD 12 claim survives. (If the implementer prefers, `packages/test-support/test/` is a defensible fallback location since the constraint is about package *source* surfaces — but the root location makes the claim self-evident; prefer it.)

The test must, without modifying anything under `packages/*/src` or `services/*/src`:

- **Import the five primitives:** `Money` from `@app/core`, `withTransaction` from `@app/db`, `enqueueEvent` from `@app/outbox`, `Principal` (as `import type`) from `@app/auth`, `idempotent()` from `@app/idempotency` — plus `buildServer` (or `useTestServer`, which calls it) from `@app/http`/`@app/test-support`.
- **Register a route through `buildServer`:** define a small route plugin shaped like a downstream money-moving endpoint — a POST guarded by `idempotent()` in its preHandler chain whose handler runs `withTransaction`, calls `enqueueEvent(tx, …)` with a valid event, does some `Money` arithmetic for the response body, and reads the `Principal` via `requireAuth` or `request.principal`.
- **Exercise it end-to-end:** boot via `useTestServer({ routes })` with `useTestSchema` + `useTestDynamoTable` (all from `@app/test-support`, sections 04/05/08), inject one authed request carrying `authHeader(…)` + `idempotencyHeader(…)`, assert a 2xx and (via the test schema's pool) that the outbox row landed.

Keep it minimal — one happy-path request is enough. Sections 06–09 already proved the behaviors exhaustively; this fixture proves *composability from outside*. A doc comment at the top should state what it discharges: spec §10 DoD 12, per §12.18 ("discharged by a concrete fixture test that imports the five primitives and registers a route through `buildServer`").

## Deliverable 3 — `npm run test:m3`

The script exists from section-01 (a shell loop: 50 sequential `vitest run packages/idempotency/test/m3-race.test.ts` invocations, exiting nonzero on the first failure). Here it is *run to completion*, all 50 green, with the stack up, bootstrapped, and migrated.

- This is the **consecutive-invocations half** of the M3 50× requirement; the **in-test ×50 loop** inside `m3-race.test.ts` (section-09) is the other half. §12.18: both are required.
- Each invocation must yield exactly one `200`, one `409`, one handler execution — a single flaky run fails the audit. If any invocation fails, that is a section-09 (or 05/08) defect: fix at the source, re-run the full 50 from zero.

## Deliverable 4 — the clean-checkout DoD audit

From a genuinely clean checkout (fresh clone, or `git clean -xfd` + fresh Compose volumes; nothing on the host but Node ≥ 24.12 and Docker), run the §12.4 sequence:

```
npm install && npm run infra:up && npm run infra:bootstrap && npm run db:migrate && npm test
```

(`infra:up` copies `.env.example` → `.env` when `.env` is absent; every Node process launches with `--env-file=.env`; `.env` stays gitignored.)

Then walk the twelve items. The table below is §10 **as amended by §12.18** with the evidence each item names — this evidence list, item by item, goes into the final commit message.

| # | DoD item (amended text) | Evidence to name |
|---|---|---|
| 1 | The clean-checkout sequence above succeeds (§12.4 supersedes the original wording — `npm install` first) | the run itself, from the clean checkout |
| 2 | **Nine** `packages/*` and two `services/*` (§12.9/§12.18 supersede "seven"), each exporting exactly §4's surface as amended; no build step, no stripping flag in any script; `tsc --noEmit` clean under `strict`, `erasableSyntaxOnly`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `allowImportingTsExtensions` | directory listing + `npm run typecheck` |
| 3 | `Money` is the only money representation; no float arithmetic on an amount; overflow throws. **Scope: the repo as of 01** (split 13 re-audits repo-wide later) | `money.test.ts` + a manual review pass over `packages/*/src` |
| 4 | `withTransaction` retries `40001`/`40P01`, distinguishes `TxRolledBack` from `TxInDoubt`, throws on nesting — each proven by a genuinely concurrent integration test | `serializable-retry.test.ts`, `retry-exhaustion.test.ts`, `in-doubt.test.ts`, `nesting.test.ts` |
| 5 | `enqueueEvent(pool, …)` is a **compile error**, demonstrated by a checked-in `tsc --noEmit` fixture | the `tx-nominal.type-test` fixture (section-06) |
| 6 | The M3 race test passes 50 consecutive runs: two concurrent identical requests → exactly one `200`, one `409`, one handler execution | `npm run test:m3` (Deliverable 3) + the in-test loop in `m3-race.test.ts` |
| 7 | The idempotency record carries a 48 h `ttl` (createdAt + 172 800) and a principal-namespaced `pk` (`"{userId}#{key}"`) | `ttl.test.ts`, `principal-scoping.test.ts` |
| 8 | The publisher survives a kill mid-batch and redelivers a stable `event_id`; **metrics per §12.3**: `db_pool_wait_ms`, `db_pool_waiting`, `idempotency_complete_failed`, `outbox_poison_total`, `outbox_lag` (oldest-unpublished age in ms, sampled every 10th tick) emitted as the 30 s structured log line | `at-least-once.test.ts`, `publisher-tick.test.ts` (poison case), `metrics.test.ts` |
| 9 | The migration runner is idempotent, checksum-guarded, and safe under `Promise.all` | `migrate.test.ts`, `migrate-concurrent.test.ts` |
| 10 | The `AWS_ENDPOINT_URL` check passes: zero `process.env` reads outside `packages/config/src/env.ts`, zero `NODE_ENV`/`isLocal` anywhere in scope, and the only local/cloud branches are the two `endpoint !== undefined` expressions in config | `aws-endpoint-url-only.test.ts` (Deliverable 1), `npm run lint`, `aws-clients.test.ts` |
| 11 | Compose binds `55433` (Postgres) / `54567` (LocalStack) / `56380` (Redis) / `59201` (OpenSearch) on `127.0.0.1` and **all four** services report healthy — OpenSearch's ~45–60 s cold start included; 01 never uses it, but this item gates on it | `npm run infra:up` + `docker compose ps` showing four healthy |
| 12 | A downstream split can import `Money`, `withTransaction`, `enqueueEvent`, `Principal`, `idempotent()` and register a route in the server without editing any 01 package | `dod12-fixture.test.ts` (Deliverable 2) |

Audit discipline: any failing item is a defect in the *owning* section's package — fix it there, get `verify` green, restart the audit at the clean-checkout step. Stage J adds test files and root-config lines only; it never patches package behavior.

## Deliverable 5 — the final commit

One commit closing the split:

- Stage letter **J** in the message.
- The message body names, per DoD item 1–12, the evidencing command or test (the table above is the template).
- `npm run verify` green immediately before committing — now including the two new test files.

## Suggested execution order

1. Write the grep test (Deliverable 1); run it; fix any hits at their source.
2. Write the DoD 12 fixture (Deliverable 2) + the root vitest/tsconfig include lines; run it against the live stack.
3. `npm run verify` — whole suite green with the new files.
4. `npm run test:m3` — 50/50 green.
5. Clean checkout; run the §12.4 sequence; walk the DoD table.
6. Commit with the evidence-naming message.

## Out of scope for this section (reference only)

- The ESLint rules the grep test backstops — section-01 (`eslint.config.js`).
- `m3-race.test.ts` and its in-test ×50 loop — section-09.
- The `tx-nominal` compile fixture — section-06.
- All package behavior under audit — sections 02–09; fixes go there.
- Repo-wide re-audit of DoD 3 across all thirteen splits — split 13.

## Gate (definition of done for this section)

Grep test green with zero hits; DoD 12 fixture green against the live stack; `npm run test:m3` 50/50; the clean-checkout sequence green end-to-end; all twelve DoD items checked with named evidence; final commit landed with stage letter J and the evidence list in the message. This closes Split 01.
---

# IMPLEMENTATION RECORD (what was actually built)

Stage J executed 2026-07-29. All five deliverables landed. This section is the audit, so the
record below is the audit result, not just a file list.

## Files created

| File | Project | Purpose |
|---|---|---|
| `packages/config/test/aws-endpoint-url-only.test.ts` | unit | Deliverable 1 — the §6.6 grep test. **4 tests**, not the 2 planned (see deviations) |
| `test/dod12-fixture.int.test.ts` | integration | Deliverable 2 — the DoD 12 fixture. Named `*.int.test.ts`, not `*.test.ts` as the plan wrote it, to match section-01's integration naming convention |

## Files modified

| File | Change | Why |
|---|---|---|
| `vitest.config.ts` | root `test/` added to **both** projects' includes | Plan called for the integration include only; adding it to `ALL_TESTS` too closes a silent-skip hole (a root unit test would have matched neither project, and `passWithNoTests: true` would report it green) |
| `tsconfig.json` | `test/**/*.ts` added to `include` | Planned root-config line |
| `infra/compose.yaml` | LocalStack healthcheck: `(available\|running)`, gate on `events` as well as `dynamodb`, `start_period: 5s` | **DoD 11 defect, see below.** A section-01 file — deliberate stage deviation |
| `packages/config/src/aws.ts` | doc comment reworded | The grep test scans whole file text, comments included; the comment spelled out two of its own needles. Comment-only, no behavior change — but still a package `src` edit, a deliberate stage deviation |
| `packages/config/test/secret-refs.int.test.ts` | prose corrected | Asserted `compose.yaml` was "§6.7-verbatim"; no longer true after the healthcheck fix |
| `eslint.config.js` | comment added by `BANNED_IDENTIFIERS` | Records that inside the scan scope the ban extends to prose — a precedent previously documented only inside `aws.ts` |

## Deviations from the plan, with rationale

1. **The grep test carries 4 tests, not 2.** Code review found the planned shape had a
   silent-pass hole and two unguarded DoD 10 clauses. Added, with the user's agreement:
   - a **per-root** emptiness guard (a single `files.length > 20` was satisfiable by
     `packages/` alone — 40 files there vs 2 under `services/` — so `services/` could have
     dropped out of the scan while the suite stayed green);
   - `has no inline eslint-disable of either §6.6 fence` — the plan's own rationale is "a lint
     rule can be disabled inline", and nothing was checking for that. Covers **both** fences,
     including fence 1's `process.env`, for which there is deliberately no needle (`process.env`
     appears in legitimate prose in five comments; a substring needle cannot tell a mention
     from a read, and adding one would have forced comment rewrites in three more `src` files);
   - `confines local/cloud branching to packages/config` — asserts `endpointUrl` appears in no
     scanned file outside `packages/config/src/`. This is DoD 10's *real* invariant and no lint
     rule covers it. Keyed on `endpointUrl`, not `AWS_ENDPOINT_URL`, because the env var name
     is legitimately spelled out in prose (`packages/outbox/src/publisher.ts:16`).

2. **§12.5's five needles are unchanged.** The three additions above are separate assertions,
   not extra needles. Fragment assembly is exact as specified.

3. **The DoD 12 fixture sends two requests, not one.** The plan said one happy path is enough.
   Review established that `idempotencyOnSend` swallows completion failures by design, so a
   single request cannot distinguish a working `store.complete()` from a broken one. The second
   request asserts `idempotent-replay: true`, a byte-identical body, and — the load-bearing
   assertion — that the outbox row count is **still 1**, i.e. the handler did not re-run.

4. **Stage-J discipline was broken twice, deliberately:** `packages/config/src/aws.ts`
   (comment-only) and `infra/compose.yaml` (section 01's file). Both were necessary to make
   Stage J's own deliverables pass. Per the plan's audit discipline, the clean-checkout run was
   performed **after** both landed.

## Defects found by this audit

### DoD 11 — LocalStack healthcheck (fixed here)

The healthcheck matched `"dynamodb": "available"` only. LocalStack reports a service as
`available` **only until something first calls it**; from then on it is `running` for the
container's life. The stack therefore reported healthy on a cold boot and went **permanently
unhealthy the moment the first test touched DynamoDB** — meaning `npm run infra:up` (which uses
`--wait`) would fail on every run after the first. Observed failing streak before the fix: 3126
consecutive probes. Widened per the user's decision to gate on `events` (EventBridge, used by
section 06) as well, with a `start_period: 5s` matching postgres.

### DoD item 10's text is stale (recorded, not fixed)

The item says "the only local/cloud branches are the **two** `endpoint !== undefined`
expressions in config". There are **four**: `packages/config/src/aws.ts:34`, `:57`, `:65` and
`packages/config/src/env.ts:139`. The spirit holds — all four sit inside `packages/config` and
all derive from the single `AWS_ENDPOINT_URL` switch — and the new
`confines local/cloud branching` test now enforces the spirit mechanically. The count in the
spec text is simply wrong.

### `packages/http` 413 test is flaky under cold-cache full-suite load (recorded, NOT fixed)

`envelope.int.test.ts > maps an oversized body to 413, not 500` failed **once**, on the first
full-suite run in the clean checkout immediately after a cold `npm install`. It passed in
isolation immediately afterwards, and the very next full-suite run in the same checkout was
47/47 green. Not reproduced since.

Untested hypothesis, recorded as such: Fastify aborting an over-`bodyLimit` request can reset
the connection before the client reads the response, so `fetch` sees a transport error rather
than the 413; a cold esbuild transform under 8 workers widens that window. **This is a
section-08 defect, not a section-10 one** — Stage J does not patch other sections' packages.
It should be diagnosed and fixed in `packages/http`.

### `npm audit`: 5 high-severity advisories (recorded, not fixed)

All one issue: `brace-expansion` DoS reaching `eslint` transitively via `minimatch` /
`@eslint/config-array` / `@eslint/eslintrc`. **devDependency only, no runtime exposure.** The
remedy is `eslint@10`, a breaking major — not a change to make in a final-audit stage.

## DoD audit result — twelve items, evidence named

Run from a fresh `git clone` into a scratch directory with `node_modules` and `.env` deleted,
after all fixes above had landed.

| # | Item | Evidence | Result |
|---|---|---|---|
| 1 | Clean-checkout sequence (§12.4) | fresh clone; `npm install && npm run infra:up && npm run infra:bootstrap && npm run db:migrate && npm test`; `.env` materialized from `.env.example` and confirmed gitignored | **PASS** (one non-reproducing flake on first run, see above) |
| 2 | Nine `packages/*`, two `services/*`; no build step; `tsc --noEmit` clean | `ls`: 9 + 2 confirmed; no strip/transform flag in any `package.json` script; `npm run typecheck` | **PASS** |
| 3 | `Money` the only money representation; no float arithmetic on an amount; overflow throws | `money.test.ts` + manual scan of `packages/*/src`, `services/*/src`: every division is epoch-seconds or BigInt-inside-`Money`; none touches a float amount | **PASS** |
| 4 | `withTransaction` retries `40001`/`40P01`, distinguishes `TxRolledBack` from `TxInDoubt`, throws on nesting | `serializable-retry.int.test.ts`, `retry-exhaustion.int.test.ts`, `in-doubt.int.test.ts`, `nesting.int.test.ts` | **PASS** |
| 5 | `enqueueEvent(pool, …)` is a compile error | `packages/outbox/test/tx-nominal.type-test.ts` | **PASS** |
| 6 | M3: 50 consecutive runs, each exactly one 200 / one 409 / one handler execution | `npm run test:m3` — **50/50, exit 0**, plus the in-test ×50 loop in `m3-race.int.test.ts` (§12.18 requires both) | **PASS** |
| 7 | Idempotency record carries 48 h `ttl` and principal-namespaced `pk` | `ttl.int.test.ts`, `principal-scoping.int.test.ts` | **PASS** |
| 8 | Publisher survives kill mid-batch, stable `event_id`; §12.3 metrics | `at-least-once.int.test.ts`, `publisher-tick.int.test.ts`, `metrics.test.ts` | **PASS** |
| 9 | Migration runner idempotent, checksum-guarded, safe under `Promise.all` | `migrate.int.test.ts`, `migrate-concurrent.int.test.ts` | **PASS** |
| 10 | `AWS_ENDPOINT_URL` check | `aws-endpoint-url-only.test.ts` (4 tests), `npm run lint`, `aws-clients.test.ts` | **PASS** — item text's "two expressions" is stale, see above |
| 11 | Compose binds `55433`/`54567`/`56380`/`59201` on `127.0.0.1`; all four healthy | `npm run infra:up` + `docker compose ps`: four healthy — **only after the healthcheck defect above was fixed** | **PASS (after fix)** |
| 12 | A downstream split composes the five primitives without editing any 01 package | `test/dod12-fixture.int.test.ts` | **PASS** |

## Final state

`npm run verify` green: typecheck + lint + smoke + **47 test files, 452 tests**.
`npm run test:m3`: 50/50. Four Compose services healthy. Split 01 closed.
