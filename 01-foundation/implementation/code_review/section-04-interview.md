# Section 04 — review triage + interview

## Asked the user

Nothing. Every finding was a defect against the plan's own text or the repo's established
invariants. The one item with design latitude — H1's replacement shape — was already scoped
by the plan (line 113: *"or config exposes that retained source **internally**"*), so the fix
followed the sanctioned option rather than needing a decision.

## Verified against the live stack, not just asserted

| Check | Result |
|---|---|
| A leftover table with a composite key, fed to `ensureTable` against real LocalStack | `existing table "ShapeProbe" does not match the §3.3 shape: key schema is …` — previously adopted silently |
| Unit project after moving `setupFiles` to integration only | `setup 0ms`, `DATABASE_URL` unset — `.env` no longer reaches unit workers |
| `npm run infra:bootstrap` twice | exit 0, exit 0 |

Earlier in the section I also mutation-checked the TTL guard (removing it fails
`ensure-table.test.ts` 1/4) and confirmed the LocalStack secret error is
`SecretsManagerServiceException: Service 'secretsmanager' is not enabled` — i.e. the call
really did reach the endpoint.

## Fixed

| # | Fix |
|---|---|
| H1 | `configSource()` is no longer exported from the package index — it stays internal to `store.ts` with a comment explaining why exporting it would be a lint-clean, grep-clean bypass of the §6.6 fence. Replaced with `resetConfigWith(overrides)`, which merges internally and never hands the environment to a caller. `useTestDynamoTable` uses it. |
| H2 | `ensureTable` now `DescribeTable`s after the swallow and throws unless the key schema, attribute definitions, billing mode and GSI count match §3.3. |
| H3 | `ensureTtl` handles all four statuses: `DISABLED` → enable; `ENABLED`/`ENABLING` → verify the attribute is `ttl` or throw; `DISABLING` → throw. |
| H4 | The minted name is recorded in `created` *before* CreateTable, so a failure anywhere still leaves `afterAll` something to delete; `ready` separately gates the public getter, so the lazy-getter contract is unchanged. The delete tolerates `ResourceNotFoundException`. |
| M1 | `sequence: { hooks: 'list' }` in `vitest.config.ts`, plus an explicit ORDERING CONTRACT in the helper's JSDoc. |
| M2 | `afterAll` restores the previous `IDEMPOTENCY_TABLE`. |
| M3 | `lastSource` is assigned inside the `.then`, under the same generation guard that installs `current`. |
| M4 | All four sites (bootstrap, the helper, both int tests) use `clientConfig()`. |
| M5 | `setupFiles` moved into the integration project only, with a comment on the unit project saying why it deliberately has none. |
| M6 | Comment corrected to the real mechanism (Vitest applies `test.env` *before* setup files; `loadEnvFile` does not overwrite). |
| M7 | `.env` resolved against `import.meta.url`; a missing file is now a hard error naming `npm run infra:up` rather than a silent skip. |
| M8 | The no-op gate compares `TableId` and `CreationDateTime` before/after instead of counting `ListTables` — stronger *and* immune to the 100-name page cap. |
| L1 | `pathToFileURL(process.argv[1]).href`. |
| L2 | A failed `UpdateTimeToLive` re-describes; an already-correct outcome is success. |
| L4 | The CLI path ends with `disposeConfig()`. |
| L5 | `randomUUID()` instead of `Math.random().toString(36)`. |
| L6 | Index comment records `disposeConfig` as an explicit §4.7 deviation for the DoD-2 audit. |
| L7 | `@aws-sdk/client-dynamodb` and `@aws-sdk/client-eventbridge` declared in root devDependencies (for `infra/`) and in `@app/test-support`; the unused `@app/core` dep removed from test-support. |
| secret-refs | Asserts `AWS_ENDPOINT_URL` is defined before the call, so the test cannot go green by reaching real Secrets Manager on a machine with ambient credentials. |

`ensure-table.test.ts` grew from 4 to 15 cases: every TTL status, the wrong-attribute case,
the lost-race case, `instanceof` discrimination between two sibling SDK exception classes,
and four wrong-shape rejections.

## Deferred

- **L3** — a table stuck in `DELETING` still produces an opaque 60-second waiter timeout.
  Low frequency; the message costs someone an hour but nothing is silently wrong. Not worth
  a poll-and-classify loop in a bootstrap script.
