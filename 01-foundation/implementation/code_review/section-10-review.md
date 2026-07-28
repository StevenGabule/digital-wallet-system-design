# Code Review: Section 10 — Final Audit (Plan Stage J)

Reviewer: `deep-implement:code-reviewer` subagent, against
`01-foundation/sections/section-10-final-audit.md` and `section-10-diff.md`.

**Verdict:** the two tests are load-bearing but under-built, and both non-test changes are
correct fixes made in the wrong stage. Nothing here is a crash or data-loss risk; the damage
is that this stage's whole job is to make DoD claims non-decorative, and three of the twelve
DoD items are still asserted rather than proven.

## 1. HIGH — the grep test has a silent-pass hole for half its scope

`expect(files.length).toBeGreaterThan(20)` is satisfied by `packages/*/src` alone (40 `.ts`
files there vs 2 under `services/*/src`). Combined with the two blanket `catch { continue }`
blocks, `services/` can drop out of the scan entirely while the suite stays green.
`packages/config/src/aws.ts` is asserted present; nothing under `services/` is.

**Verified:** packages 40 files, services 2. Hole is real.

## 2. HIGH — the grep test does not backstop ESLint fence 1, though its docstring says it does

There is no `process.env` needle. DoD 10's first clause ("zero `process.env` reads outside
`packages/config/src/env.ts`") is defended by a lint rule alone — one inline
`eslint-disable-next-line no-restricted-properties` and it is silently false. Compounding
this, `EXCLUDED = 'packages/config/src/env.ts'` is currently pure ceremony: env.ts contains
none of the five needles. A sixth needle `'process' + '.env'` would fix both at once.

## 3. HIGH — DoD 10's actual invariant is unguarded

The needles catch hardcoded endpoints and two identifier spellings. They do not catch the
realistic regression: a package outside `packages/config` doing
`if (getConfig().aws.endpointUrl !== undefined)`. That defeats no lint rule and no needle.

Related audit miss: DoD item 10 says "the only local/cloud branches are the **two**
`endpoint !== undefined` expressions in config." **There are four** — `aws.ts:34`, `:57`,
`:65`, `env.ts:139`. The spirit holds (all inside `packages/config`, all derived from one
switch) but the audit should record the deviation, not sign off on stale text.

**Verified:** four expressions, all under `packages/config/src`. Only `endpointUrl` mention
outside config is a comment in `packages/outbox/src/publisher.ts:16`.

## 4. HIGH — `vitest.config.ts` opens a new silent-skip hole

Only the integration project got the root `test/` include. `ALL_TESTS` is still
packages+services only, so a future root `test/foo.test.ts` unit file runs in neither
project and `passWithNoTests: true` reports it green — precisely the failure mode the
comment above `ALL_TESTS` says both projects exist to prevent. That comment is now false.

## 5. MEDIUM — the DoD 12 fixture never touches `@app/http` directly

It registers through `useTestServer` (a test-only 01 package) rather than `buildServer`.
The plan permits this, so not a violation, but what is proven is that a test harness
composes, not that a downstream *service* can. Also: root `package.json` declares no
`@app/*` and no `fastify` dependency — the fixture resolves through workspace hoisting
(phantom dependencies), so it is more permissive than the thing it simulates.

## 6. MEDIUM — one request is one request too few

The single POST exercises `idempotent()`'s claim path but never completion or replay, and
`idempotencyOnSend` swallows every completion failure by design — so a totally broken
`store.complete()` is invisible to this fixture. Replay-on-retry is the *composition* claim,
not a re-proof of section 09.

Smaller, same file: the outbox assertion never checks `payload`, so the Money-through-jsonb
path is unasserted; the docstring says "§5.3's chain and nothing extra" while omitting
`requireScopes`, which §5.3's chain includes; and `AGGREGATE = newId('usr')` uses a *user*
id as the aggregateId of a `transfer.completed` event — which matters because this file is
explicitly the exemplar downstream splits will copy.

## 7. MEDIUM — stage discipline: two of four changes are not "test files and root-config lines"

The plan says twice that Stage J never patches package behavior. `packages/config/src/aws.ts`
is a package src file (comment-only, but still a src edit made to satisfy a test written in
the same commit) and `infra/compose.yaml` is section 01's. Both fixes are correct and
neither should be reverted, but: (a) the clean-checkout audit must run *after* they landed,
and (b) the commit message must name them as deviations. Also
`packages/config/test/secret-refs.int.test.ts` asserts in prose that "`compose.yaml` is
§6.7-verbatim and owned by section 01" — now stale.

## 8. MEDIUM — the LocalStack healthcheck fix is right but does not go far enough

`(available|running)` is the correct diagnosis. But the gate still keys on `dynamodb` alone
while split 01 also depends on `events` (EventBridge) at test time, and `localstack` has no
`start_period` where `postgres` does.

## 9. LOW — needle set is narrower than the fence it backstops

`eslint.config.js` bans six spellings; the grep test checks two, case-sensitively (`IS_LOCAL`
is not caught by the `isLocal` needle). §12.5 pins the five needles, so this is
spec-conformant — but the docstring must not claim to backstop the identifier fence wholesale.

## 10. LOW — assorted

- `readdirSync(dir, { recursive: true })` returns directories too; a directory named `*.ts`
  reaches `readFileSync` and throws EISDIR rather than reporting a hit.
- `expect(files).not.toContain(EXCLUDED)` passes vacuously if env.ts is renamed.
- The `aws.ts` reword sets a repo-wide precedent (no file under any `src/` may spell the ban
  in prose) documented only inside `aws.ts` and the test; it belongs next to
  `BANNED_IDENTIFIERS` in `eslint.config.js`.
- Deliverables 3/4/5 are runtime activities not evidenced by the diff — expected, but the
  section gate is not met by the diff alone.

## What is genuinely good

`repoRoot` resolution from `import.meta.url` is correct and fails loudly rather than empty;
fragment assembly is exact per §12.5; the fixture's hook registration order matches
`m3-race.int.test.ts` and relies correctly on `sequence.hooks: 'list'`; reading the outbox
row through `db.pool` rather than the handler's pool is the right instinct; and the 9750
arithmetic assertion (rather than a bare 2xx) is exactly what stops a fixture from being
decorative.
