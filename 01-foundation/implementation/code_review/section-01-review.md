# Section 01 — code review (subagent)

## Compliant
engines >=24.12, no TS runtime flags, verify &&-chained; tsconfig.base locked set exact
(no paths, no rewriteRelativeImportExtensions); 9 packages + 2 services with correct
exports; compose.yaml byte-faithful; .env.example matches ports, secret 41 chars;
.gitattributes correct; §12.5 override list exact.

## Findings
- HIGH: gate 4 (realpath-escape smoke import) run by hand then discarded — not in `verify`.
  With passWithNoTests + zero tests, `verify` proves nothing about the load-bearing runtime
  assumption.
- HIGH: unit/integration projects defined but `npm test` runs both; no `--project` scripts.
  From section 05 on, `verify` would require a live Compose stack.
- MED-HIGH: fence 1 (`no-restricted-properties`) bypassed by `import { env } from 'node:process'`
  and `const { env } = process`.
- MED-HIGH: fence 3 bans only the `@app/test-support` specifier; relative
  `../../test-support/src/index.ts` sails through.
- MED: `engines` advisory without `.npmrc` engine-strict=true.
- MED: `infra:up` uses `;` after the cp — a failed copy still starts the stack.
- MED: unit project `exclude` replaces Vitest defaults instead of extending them.
- MED: narrow include globs + passWithNoTests ⇒ a `src/*.test.ts` file is silently skipped.
- MED: `test:m3` path renamed to `m3-race.int.test.ts` (plan said `m3-race.test.ts`) —
  undocumented cross-section contract change.
- LOW-MED: `"types": ["node"]` disables automatic @types/* pickup for later sections.
- LOW: `infra/**` in the no-restricted-imports override is dead (rule only enabled under
  packages/services).
- LOW (plan-inherited): postgres healthcheck has no `start_period`; no inter-package
  workspace deps declared; test-support's own src cannot read process.env under §12.5.
