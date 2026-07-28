# Section 01 — review triage + interview

## Asked the user (real tradeoffs)

**1. `start_period` on the postgres healthcheck — deviate from a "use this file exactly" block?**
Decision: **add `start_period: 5s`**, with the rationale recorded as a comment in
`infra/compose.yaml` and in the section doc. `pg_isready` answers Postgres' temporary init
server on first boot, so `--wait` can report healthy just before the real server restarts;
the resulting connection-refused flake would present as a section-05 migration-runner bug.

**2. §12.5's `process.env` override list omits `packages/test-support/src/**`.**
Decision: **defer to section 09**. Keep §12.5 faithful. test-support helpers take config as
an argument rather than reading env; if section 09's harness genuinely cannot, amend the
override then with the concrete need on the table.

## Auto-fixed (applied, no user input needed)

| Finding | Fix |
|---|---|
| HIGH — gate 4 (realpath-escape smoke import) was run by hand and discarded; `verify` on an empty repo proves nothing | Added `"smoke": "node --input-type=module -e \"await import('@app/core')\""` and chained it into `verify` between `lint` and `test`. Deviation from the plan's 3-step `verify`; recorded in the section doc. |
| HIGH — unit/integration projects defined but no way to target either | Added `test:unit` / `test:int` (`vitest run --project <name>`). `test` and `verify` keep the plan's behaviour of running both — the DoD runs against a live stack by design. |
| MED-HIGH — fence 1 bypassed by `import { env } from 'node:process'` and `const { env } = process` | Added two `no-restricted-syntax` selectors alongside the `process.env` property ban, repeated into the packages/services block (a later `files` block replaces the rule outright rather than merging). §12.5 override now re-enables only the identifier selectors. Verified by lint probe: all three forms error. |
| MED-HIGH — fence 3 banned only the `@app/test-support` specifier | Added `**/test-support/**` to the same `patterns` group. Verified by lint probe: both the specifier and `../../test-support/src/index.ts` error. |
| MED — `engines` advisory only | Added `.npmrc` with `engine-strict=true`. Node >= 24.12 is the entire no-build-step premise; a Node 22 contributor should fail at install, not at section 04. |
| MED — `infra:up` used `;` after the `.env` copy, so a failed `cp` still started the stack | Changed to `{ [ -f .env ] \|\| cp .env.example .env; } && docker compose ...`. |
| MED — unit project `exclude` replaced Vitest's defaults instead of extending them | `exclude: [...configDefaults.exclude, INTEGRATION_GLOB]`. |
| MED — narrow `test/**` include + `passWithNoTests` would silently skip a `src/*.test.ts` | Broadened both projects to `packages/*/**/*.test.ts` and `services/*/**/*.test.ts`, so a test beside its source is always collected. |
| LOW-MED — `"types": ["node"]` disables automatic `@types/*` pickup | Removed the pin; later sections' `@types/*` now resolve automatically. |

## Let go (nitpicks / plan-inherited, deliberately not changed)

- Dead `infra/**` entry in the `no-restricted-imports` override — the rule is only enabled
  under `packages/**` + `services/**`, so the entry is a no-op. Kept: it documents that
  `infra/bootstrap.ts` (section 04) may use test-support by design, not by oversight.
- `test:m3` points at `m3-race.int.test.ts` (plan said `m3-race.test.ts`) — the rename follows
  this section's `.int.test.ts` convention. Not reverted; recorded in the section doc so
  section 09 produces the right filename.
- No inter-package workspace dependencies declared. The plan permits deferral; each consumer
  section adds its own. The DAG stays documented-but-unenforced, which is acceptable at this
  size.
