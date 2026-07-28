# Code Review Interview: Section 10 — Final Audit

Ten findings. Two went to the user as genuine tradeoffs; six were auto-fixed; two were let go.
Three of the review's load-bearing claims were independently verified before acting on them
(see "Verification" at the end) — all three held.

---

## Asked the user

### Q1 — grep-test scope vs §12.5's pinned five needles (findings 2 + 3)

The review showed the five pinned needles leave DoD 10's two real invariants unguarded:
`process.env` reads (fence 1 had no test backstop at all) and `endpointUrl` branching outside
`packages/config`. Both fixes mean deviating from §12.5's pinned list.

**User chose: "Add both, record as deviation."**

**Applied — with one substitution, made explicitly:**

- **`endpointUrl` confinement: applied as asked.** New test
  `confines local/cloud branching to packages/config` asserts `endpointUrl` appears in no
  scanned file outside `packages/config/src/`. Keyed on `endpointUrl` (the config accessor)
  and NOT on `AWS_ENDPOINT_URL` (the env var name) — the env var name is legitimately spelled
  out in prose, e.g. `packages/outbox/src/publisher.ts:16`, and a needle on it would force a
  comment rewrite there for no safety gain.

- **`process.env`: NOT added as a sixth needle. Substituted a stricter check.** A literal
  `process.env` needle hits five *prose* mentions in existing comments
  (`packages/config/src/store.ts:4,56`, `packages/config/src/index.ts:56,57`,
  `packages/test-support/src/dynamo.ts:79`) — all legitimate, none a read. Adding the needle
  would have required rewriting comments in three more package `src` files, which is exactly
  the Stage-J discipline problem finding 7 raises. Instead, new test
  `has no inline eslint-disable of either §6.6 fence` scans for inline disables of
  `no-restricted-properties` / `no-restricted-syntax`, plus bare rule-less `eslint-disable`.
  This closes the *exact* hole the plan's rationale names ("a lint rule can be disabled
  inline") and covers **both** fences rather than just fence 1's member expression.
  Recorded as a deviation from the user's literal instruction; the intent — no unbacked
  DoD 10 clause — is met, and more tightly.

### Q2 — LocalStack healthcheck scope (finding 8)

The gate keyed on `dynamodb` alone while split 01 also uses `events` (EventBridge), and
unlike postgres it had no `start_period`.

**User chose: "Gate on dynamodb + events, add start_period."** Applied to
`infra/compose.yaml`: both services must be `available|running`, `start_period: 5s` matching
postgres. Recorded as a section-01 deviation in the commit message.

---

## Auto-fixed (no tradeoff)

| # | Finding | Fix |
|---|---------|-----|
| 1 | Silent-pass hole: `files.length > 20` satisfied by `packages/` alone (40 files vs `services/` 2), so `services/` could drop out of the scan and stay green | Scan results keyed **per root** in a `Map`; each root asserted non-empty individually; both `services/*/src/main.ts` files asserted present by name. The outer `catch { continue }` around the scan-root read was removed — a missing scan root must throw, not be skipped |
| 4 | `vitest.config.ts` — only the integration project got the root `test/` include, so a future root unit test would match neither project and `passWithNoTests` would call it green | Added `'test/**/*.test.ts'` to `ALL_TESTS`, with a comment explaining why the root entry carries the same weight as the other two |
| 6a | Fixture never exercised completion or replay; `idempotencyOnSend` swallows completion failures by design, so a broken `store.complete()` was invisible | Second POST with the same key: asserts `idempotent-replay: true`, a byte-identical body, and — the load-bearing one — that the outbox row count is **still 1**, i.e. the handler did not re-run |
| 6b | Outbox `payload` unasserted, so the Money-through-jsonb path was unproven | `expect(payload).toMatchObject({ netMinor: 9750, feeMinor: 250 })` |
| 6c | `AGGREGATE = newId('usr')` — a *user* id as the aggregate of a `transfer.completed` event, in the file downstream splits will copy | `newId('txn')`, with a comment saying why |
| 6d | Docstring claimed "§5.3's chain and nothing extra" while omitting `requireScopes` | Added `requireScopes('wallet:write')` to the preHandler chain, so the claim is now true |
| 7b | `packages/config/test/secret-refs.int.test.ts` asserted in prose that `compose.yaml` is "§6.7-verbatim and owned by section 01" — stale once section 10 corrected the healthcheck | Prose corrected, noting what changed and that the `SERVICES` list it depends on is untouched |
| 9 | Docstring overclaimed: the test backstops 2 of fence 2's 6 spellings, case-sensitively | Docstring rewritten to state precisely what is and is not backstopped, naming `IS_LOCAL`, `isProduction`, `isTest`, `LOCALSTACK` as lint-only |
| 10a | `readdirSync(recursive)` returns directories; a directory named `*.ts` would hit `readFileSync` and throw EISDIR rather than being reported | `statSync(...).isFile()` filter |
| 10b | `not.toContain(EXCLUDED)` passes vacuously if `env.ts` is renamed | Assert `env.ts` exists on disk first |
| 10c | The "no file under `src/` may spell the ban even in prose" precedent was documented only inside `aws.ts` and the test | One-liner added next to `BANNED_IDENTIFIERS` in `eslint.config.js` (which is outside the scan scope, hence able to spell them out) |

---

## Let go

- **Finding 5 — the fixture registers through `useTestServer`, not `buildServer` directly.**
  The section plan explicitly permits this: "plus `buildServer` (or `useTestServer`, which
  calls it)". `useTestServer` calls the real `buildServer`, so the production plugin chain,
  error handler and envelope are all exercised; importing `buildServer` again to assert the
  same mount would be ceremony. The phantom-dependency observation (root `package.json`
  declares no `@app/*` or `fastify`; the fixture resolves via workspace hoisting) is a true
  fact about npm workspaces, not something a fixture can fix without a fake manifest.
- **Finding 10's last bullet — deliverables 3/4/5 not evidenced by the diff.** Correct and
  expected: they are runtime activities. All three were then executed (see the commit
  message and the section doc).

---

## Audit findings recorded, not "fixed"

- **DoD item 10's text is stale.** It says "the only local/cloud branches are the **two**
  `endpoint !== undefined` expressions in config". There are **four**:
  `packages/config/src/aws.ts:34`, `:57`, `:65` and `packages/config/src/env.ts:139`. The
  spirit holds — all four are inside `packages/config`, all derived from the single
  `AWS_ENDPOINT_URL` switch — and the new `confines local/cloud branching` test now enforces
  the spirit mechanically. The count in the spec text is wrong and is recorded as such rather
  than silently signed off.
- **`npm audit` reports 5 high-severity advisories** in the clean install, all one issue:
  `brace-expansion` DoS reaching `eslint` transitively via `minimatch` / `@eslint/config-array`
  / `@eslint/eslintrc`. **devDependency only — no runtime exposure.** The fix is
  `eslint@10`, a breaking major. Not taken in a final-audit stage; recorded for a later split.
- **Stage-J discipline deviations** (finding 7), both deliberate and both named in the commit
  message: `packages/config/src/aws.ts` (comment-only, no behavior change) and
  `infra/compose.yaml` (section 01's file). Per the plan's audit discipline, the
  clean-checkout run was performed **after** these landed, not before.

---

## Verification

Claims checked directly rather than taken on trust:

1. "40 `.ts` files under `packages/*/src` vs 2 under `services/*/src`" — **confirmed**, so the
   single-count guard was genuinely satisfiable by one root alone.
2. "There are four `endpoint !== undefined` expressions, not two" — **confirmed**, all four
   under `packages/config/src`.
3. "The only `endpointUrl`/`AWS_ENDPOINT_URL` mention outside config src is a comment in
   `packages/outbox/src/publisher.ts:16`" — **confirmed**, which is why the new assertion is
   keyed on `endpointUrl` rather than the env var name.
