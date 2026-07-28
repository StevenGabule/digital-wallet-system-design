# Section 01 — Scaffold + Compose Stack (Plan Stage A)

## Goal

Stand up the empty monorepo skeleton and the local infrastructure stack for Split 01 of a custodial digital-wallet backend. This section produces no application logic and no tests — it delivers the repository shape, toolchain configuration, lint fences, and Docker Compose stack that every later section builds on.

**This stage carries no TDD claim.** It is gated by verifiable checks (below), not by tests. Vitest must pass on zero tests via `passWithNoTests: true`.

## Dependencies

- Depends on: nothing (first section; fresh repo — nothing exists but planning docs).
- Blocks: every other section (02–10).

## Background: non-negotiables that shape the scaffold

1. **No build step.** Node ≥ 24.12 runs `.ts` files natively (type stripping is default since 22.18, stable in 24.12). No `--experimental-strip-types` or any other flag appears in any script. `tsc --noEmit` is the only type gate.
2. **Local vs. cloud is `AWS_ENDPOINT_URL` and nothing else.** Enforced by ESLint rules configured in this section (and later by a grep test in the final-audit section). Redis has its own `REDIS_URL` — Redis is not AWS.
3. **Workspace type-stripping mechanics.** Node refuses to strip types under `node_modules`, but the check is on the **realpath** — npm-workspace symlinks escape it. Therefore every workspace package sets `"exports": { ".": "./src/index.ts" }` and is imported as `@app/*` directly. Never run with `--preserve-symlinks`. Relative imports must carry `.ts` extensions. **No tsconfig `paths`** — the runtime ignores them.
4. **`erasableSyntaxOnly`**: no enums, no namespaces, no parameter properties, no decorators, `import type` for all type-only imports (`verbatimModuleSyntax` makes this mandatory at runtime, not stylistic).
5. Sequential `verify`: `typecheck && lint && test` — chained with `&&`, never piped (piping swallows exit codes).

## Version pins (research-validated; do not float below)

| Dependency | Pin | Why |
|---|---|---|
| Node | `"engines": { "node": ">=24.12" }`, no flags | type stripping stable; 22 in maintenance |
| TypeScript | `^5.8` | `erasableSyntaxOnly` |
| vitest | `^3` | current major |
| eslint | current major (flat config) | the two restricted-syntax fences |
| postgres image | `postgres:16-alpine` | project stack pin |
| localstack image | **`localstack/localstack:4.14`** | last token-free tag; ≥ 4.0 required because `ReturnValuesOnConditionCheckFailure` silently no-ops on 3.x; CalVer tags (`2026.x`) require an auth token |
| redis image | `redis:7-alpine` | declared by 01, used by split 12 |
| opensearch image | `opensearchproject/opensearch:2` | declared by 01, used by split 09 |

Runtime dependencies (fastify `^5.10.0`, fastify-plugin `^5`, pg `^8.22.0`, pino `^9`, AWS SDK v3 `^3.6xx`, redis `^4`) are installed per-package in later sections; only root devDependencies (typescript, vitest, eslint + TS parser tooling) are needed now.

## Acceptance gates (run in this order)

1. **`docker pull localstack/localstack:4.14` succeeds without any credentials or auth token.** Run this FIRST — if this tag ever gates on a token, every later split is dead, and we need to know now, not at Stage F.
2. `npm run infra:up` brings up the Compose stack and **all four services report healthy** (postgres, localstack, redis, opensearch). OpenSearch's ~45–60 s cold start is an accepted cost — 01 never uses it, but the project DoD gates on it.
3. `npm run verify` is green on the empty skeleton (`tsc --noEmit` clean, lint clean, vitest passing with zero tests via `passWithNoTests`).
4. **Realpath-escape check:** after `npm install`, `node --input-type=module -e "await import('@app/core')"` (or an equivalent smoke import of any skeleton package) runs without flags and without error — proving workspace-symlinked `.ts` `exports` strip correctly at runtime.

## Deliverables

### 1. Target layout

```
package.json                  # workspaces; engines >=24.12; scripts below
tsconfig.base.json
tsconfig.json
eslint.config.js              # process.env ban (+ overrides); identifier ban; test-support fence
vitest.config.ts              # passWithNoTests; unit + integration projects; maxWorkers pinned
.env.example
.gitattributes                # *.sql text eol=lf
.gitignore                    # node_modules, .env
packages/
  clock/          @app/clock
  core/           @app/core
  config/         @app/config
  db/             @app/db
  http/           @app/http
  auth/           @app/auth
  idempotency/    @app/idempotency
  outbox/         @app/outbox
  test-support/   @app/test-support
services/
  api/
  outbox-publisher/
infra/
  compose.yaml                # verbatim below
```

**Nine packages, two services** — this count is normative (the amended DoD supersedes an older "seven"). `infra/bootstrap.ts` and `infra/migrations/*.sql` are created by later sections (04 and 05); create the `infra/` directory now with only `compose.yaml`.

### 2. Root `package.json`

- `"private": true`, `"type": "module"`, `"workspaces": ["packages/*", "services/*"]`, `"engines": { "node": ">=24.12" }`.
- Scripts (all Node processes launch with `--env-file=.env`; no TS flags anywhere):
  - `infra:up` — copy `.env.example` → `.env` if `.env` is absent, then `docker compose -f infra/compose.yaml up -d --wait` (Compose v2 `--wait` blocks on healthchecks; a small script is fine if you prefer explicit polling of all four healthchecks).
  - `infra:down` — `docker compose -f infra/compose.yaml down`.
  - `infra:bootstrap` — `node --env-file=.env infra/bootstrap.ts` (target file lands in section 04; declaring the script now is fine — it is not executed by `verify`).
  - `db:migrate` — `node --env-file=.env` invoking the migration-runner entry point (lands in section 05; path may be finalized there).
  - `test` — `vitest run`.
  - `test:m3` — 50 **consecutive** invocations of the M3 race suite, e.g. a shell loop `for i in $(seq 1 50); do vitest run packages/idempotency/test/m3-race.test.ts || exit 1; done` (suite lands in section 09).
  - `typecheck` — `tsc --noEmit`.
  - `lint` — `eslint .`.
  - `verify` — `npm run typecheck && npm run lint && npm run test` (sequential `&&`, never piped).
- Root devDependencies: `typescript@^5.8`, `vitest@^3`, eslint + typescript-eslint parser tooling.

### 3. `tsconfig.base.json` / `tsconfig.json`

`tsconfig.base.json` carries the locked compiler-option set (all required, none optional):

- `module: "nodenext"`, `target: "esnext"`, `noEmit: true`, `strict: true`
- `erasableSyntaxOnly: true`
- `verbatimModuleSyntax: true`
- `allowImportingTsExtensions: true` — and do **not** also set `rewriteRelativeImportExtensions` (pick exactly one; the manifest picked this one)
- `noUncheckedIndexedAccess: true`
- `exactOptionalPropertyTypes: true`
- **No `paths`.**

Root `tsconfig.json` extends the base and includes `packages/**/src`, `packages/**/test`, `services/**/src`, `infra/`, and the root config files, so a single `tsc --noEmit` covers the whole repo. (A later section adds a deliberately-failing compile fixture for `Tx` nominality; it will manage its own exclusion — no provision needed here.)

### 4. Nine package skeletons + two service skeletons

Each `packages/*/package.json`:

```json
{
  "name": "@app/<name>",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" }
}
```

Each package gets `src/index.ts` containing only `export {};` (placeholder so `tsc` and the smoke import succeed). Declare inter-package workspace dependencies (`"@app/core": "*"` etc.) following the dependency order — they may be added now or as each consumer section lands:

```
clock → core → config → db → {http, auth, outbox} → idempotency → services
test-support grows alongside; dev-only
```

`services/api` and `services/outbox-publisher` get a `package.json` (same shape, no `exports` needed) and an empty `src/main.ts` placeholder; their real content lands in sections 08 and 06 respectively.

### 5. `eslint.config.js` (flat config)

Three fences, configured with TypeScript parsing over `packages/**` and `services/**`:

1. **`no-restricted-properties`** — `process.env` is an error everywhere, with overrides permitting it only in: `packages/config/src/env.ts`, `**/*.test.ts`, `**/test/**`, `infra/**`, `vitest.config.ts`.
2. **`no-restricted-syntax`** — the identifiers `NODE_ENV`, `isLocal`, `IS_LOCAL`, `isProduction`, `isTest`, `LOCALSTACK` are errors under `packages/**` and `services/**`.
3. **test-support fence** — `@app/test-support` is dev-only: a `no-restricted-imports` rule bans importing it, with overrides for `**/*.test.ts` (and `**/test/**` fixtures) and `infra/**`.

(The companion grep test that backstops rule 1–2 belongs to the final-audit section, not here.)

### 6. `vitest.config.ts`

- `passWithNoTests: true` — required for gate 3; the skeleton has zero tests.
- Two projects, **unit** and **integration**, so integration suites (which need the live Compose stack) can be targeted or excluded independently. The split mechanism (directory vs. filename convention) is the implementer's choice; pick one now and keep it consistent — later sections tag each test file as unit or integration.
- **`maxWorkers` pinned** to an explicit number, and a test-profile `DB_POOL_MAX` override (e.g. `env: { DB_POOL_MAX: '5' }` in the config) so that `workers × test-pool-size + publisher process` stays comfortably under Postgres `max_connections=200`. Example budget: 8 workers × 5 connections = 40, plus publisher and headroom. Record the chosen numbers in a comment next to the pin — later sections rely on this budget holding.

No transform configuration is needed: Vitest handles TS itself via esbuild; the runtime never type-checks, which is why `tsc --noEmit` sits in `verify`.

### 7. `.gitattributes`, `.gitignore`, `.env.example`

- `.gitattributes`: `*.sql text eol=lf` — the migration runner (section 05) checksums file **bytes**; CRLF checkouts would produce false `MigrationChecksumMismatch`.
- `.gitignore`: `node_modules/`, `.env` (`.env` stays gitignored; `infra:up` materializes it from the example).
- `.env.example` ships **working local values for every required variable** so the clean-checkout sequence works with zero manual editing. Values must line up with the Compose port bindings:

```
DATABASE_URL=postgres://wallet:wallet@127.0.0.1:55433/wallet
AWS_REGION=us-east-1
AWS_ENDPOINT_URL=http://127.0.0.1:54567
IDEMPOTENCY_TABLE=IdempotencyKeys
EVENT_BUS_NAME=wallet-events
AUTH_JWT_SECRET=<any dev-only value of at least 32 characters>
AUTH_ISSUER=wallet-local
LOG_LEVEL=info
PORT=3000
REDIS_URL=redis://127.0.0.1:56380
OPENSEARCH_URL=http://127.0.0.1:59201
```

The `AUTH_JWT_SECRET` **must be ≥ 32 characters** — section 03's `initConfig` rejects shorter secrets, and a short example value would break the clean-checkout DoD run. Optional tuning knobs (`DB_POOL_MAX`, `DB_STATEMENT_TIMEOUT_MS`, `OUTBOX_*`, etc.) may be omitted; config supplies defaults.

### 8. `infra/compose.yaml` — verbatim

Ports are fixed by the project manifest — **55433** Postgres, **54567** LocalStack, **56380** Redis, **59201** OpenSearch — all bound to `127.0.0.1` so native local services don't collide and nothing is reachable off-host. Use this file exactly:

```yaml
# infra/compose.yaml
name: wallet
services:
  postgres:
    image: postgres:16-alpine
    command: ["postgres", "-c", "max_connections=200", "-c", "fsync=on"]
    environment: { POSTGRES_USER: wallet, POSTGRES_PASSWORD: wallet, POSTGRES_DB: wallet }
    ports: ["127.0.0.1:55433:5432"]
    volumes: ["pgdata:/var/lib/postgresql/data"]
    healthcheck: { test: ["CMD-SHELL", "pg_isready -U wallet -d wallet"], interval: 2s, retries: 30 }
  localstack:
    # 4.14: last token-free tag; >=4.0 required — ReturnValuesOnConditionCheckFailure
    # (M3's claim mechanism) silently no-ops on 3.x. CalVer tags need an auth token.
    image: localstack/localstack:4.14
    environment: { SERVICES: "dynamodb,sqs,sns,events,s3,kms", DEBUG: "0" }   # kms per manifest §9.4
    ports: ["127.0.0.1:54567:4566"]
    volumes: ["localstack:/var/lib/localstack"]
    healthcheck:
      test: ["CMD-SHELL", "curl -sf localhost:4566/_localstack/health | grep -q '\"dynamodb\": \"available\"'"]
      interval: 3s
      retries: 40
  redis:                       # declared by 01, used by 12
    image: redis:7-alpine
    ports: ["127.0.0.1:56380:6379"]
    healthcheck: { test: ["CMD", "redis-cli", "ping"], interval: 2s, retries: 20 }
  opensearch:                  # declared by 01, used by 09
    image: opensearchproject/opensearch:2
    environment:
      discovery.type: single-node
      DISABLE_SECURITY_PLUGIN: "true"
      OPENSEARCH_JAVA_OPTS: "-Xms512m -Xmx512m"
    ports: ["127.0.0.1:59201:9200"]
    healthcheck:
      test: ["CMD-SHELL", "curl -sf localhost:9200/_cluster/health | grep -qE '\"status\":\"(green|yellow)\"'"]
      interval: 5s
      retries: 40
volumes: { pgdata: {}, localstack: {} }
```

`max_connections=200` is deliberate: `DB_POOL_MAX=20` times a handful of local processes exceeds Postgres' default 100, and that failure would look like a bug in the ledger rather than in the stack.

## Suggested order of work

1. `docker pull localstack/localstack:4.14` (gate 1 — do this before writing anything).
2. Root `package.json`, `.gitignore`, `.gitattributes`, `.env.example`.
3. `tsconfig.base.json` + root `tsconfig.json`.
4. Nine package skeletons + two service skeletons (placeholder `src/index.ts` / `src/main.ts`).
5. `eslint.config.js`, `vitest.config.ts`.
6. `infra/compose.yaml`, then the `infra:up` script including the `.env` copy step.
7. `npm install`; run gates 2–4.
8. One commit for the whole stage, with the stage letter in the message (e.g. `Stage A: scaffold + Compose stack`).

## AS BUILT (post-implementation)

All four acceptance gates passed:

1. `docker pull localstack/localstack:4.14` — succeeded with no credentials or auth token.
2. `npm run infra:up` — all four containers reported `Healthy` under `--wait`.
3. `npm run verify` — green (`tsc --noEmit` clean, `eslint .` clean, vitest exits 0 via
   `passWithNoTests`).
4. `node --input-type=module -e "await import('@app/core')"` — ran with no flags, no error.
   Now permanent as the `smoke` script (see deviations).

Toolchain actually resolved: Node v24.16.0, npm 11.13.0, TypeScript 5.8.x, Vitest 3.2.7,
ESLint 9.x, `@typescript-eslint/parser` 8.x, `@types/node` ^24.

### Files created

```
package.json  .npmrc  tsconfig.base.json  tsconfig.json  eslint.config.js
vitest.config.ts  .env.example  .gitattributes  infra/compose.yaml
packages/{clock,core,config,db,http,auth,idempotency,outbox,test-support}/
    package.json + src/index.ts   ("export {};" placeholder)
services/{api,outbox-publisher}/package.json + src/main.ts
```

`.gitignore` already existed and already covered `node_modules/` and `.env`; unchanged.
Service packages are named `@app/service-api` and `@app/service-outbox-publisher` to avoid
colliding with the `@app/<name>` package namespace.

### Test count

Zero, by design — this stage carries no TDD claim. The two lint fences were instead verified
by throwaway probe files run through `eslint` directly: a probe using `process.env`,
`import { env } from 'node:process'`, `const { env } = process` and `isLocal` produced 6
errors; a probe importing `@app/test-support` both by specifier and by relative path
produced 2. Probes were deleted, not committed.

### Deviations from the plan (all from code review; see
`01-foundation/implementation/code_review/section-01-interview.md`)

| Deviation | Rationale |
|---|---|
| `verify` is `typecheck && lint && smoke && test`, not the plan's three steps. New `smoke` script re-runs gate 4. | Gate 4 is the load-bearing runtime assumption (workspace-symlinked `.ts` `exports` strip with no flags). Run-once-by-hand meant a regression would surface in section 08, not here. |
| Added `test:unit` / `test:int` (`vitest run --project <name>`). `test` and `verify` still run both projects, as planned. | Deliverable 6 asks for the two projects so integration can be targeted or excluded; without these scripts that was unimplemented. |
| Added `.npmrc` with `engine-strict=true`. | `engines` alone is advisory — a Node 22 contributor would install cleanly and fail confusingly at section 04. |
| `infra/compose.yaml` postgres healthcheck gained `start_period: 5s` (one line off the "use this file exactly" block). | `pg_isready` answers Postgres' temporary init server on first boot; `--wait` can report healthy just before the real server restarts. Rationale comment lives in the file. User-approved. |
| `tsconfig.base.json` omits `"types"` entirely rather than pinning `["node"]`. | Pinning disables automatic `@types/*` inclusion; sections 03–09 install their own. |
| ESLint fence 1 gained two `no-restricted-syntax` selectors (`import … from 'node:process'`, `const { env } = process`) beside the `process.env` property ban. | `no-restricted-properties` only matches the member expression; under nodenext the import form is the one a contributor reaches for first, and it also evades a naive `process.env` grep. |
| ESLint fence 3's pattern group gained `**/test-support/**`. | With `allowImportingTsExtensions` on, a relative import into test-support's source bypassed the specifier-only ban. |
| Vitest projects collect `packages/*/**/*.test.ts` (not just `test/**`), and unit `exclude` extends `configDefaults.exclude`. | A test written beside its source would otherwise be collected by neither project, and `passWithNoTests: true` would report that as green. |
| `infra:up` sequences with `{ … ; } && docker compose`, not `;`. | A failed `cp` must not start a stack the app can't reach. |

### Contracts later sections must honour

- **Integration-test naming:** `*.int.test.ts`. Section 09's race suite is therefore
  `packages/idempotency/test/m3-race.int.test.ts` (the plan wrote `m3-race.test.ts`);
  `test:m3` already points there.
- **Connection budget:** 8 Vitest workers × `DB_POOL_MAX=5` = 40, plus the publisher, under
  `max_connections=200`. Both numbers are named constants in `vitest.config.ts`; change them
  together.
- **§12.5 scope:** `packages/test-support/src/**` is *not* on the `process.env` override list.
  test-support helpers take config as arguments. Revisit only if section 09 proves it
  impossible.
- **Inter-package workspace deps** are still undeclared; each consumer section adds its own
  (`"@app/core": "*"` etc.).

## What NOT to do

- No `--experimental-strip-types`, `--experimental-transform-types`, or `--preserve-symlinks` in any script, ever.
- No tsconfig `paths`; no `rewriteRelativeImportExtensions` alongside `allowImportingTsExtensions`.
- No `localstack:3` or CalVer LocalStack tags; no `postgres` default-port binding.
- No application code, no migrations, no bootstrap script — those belong to sections 02–09.
- Do not pipe `verify`'s sub-commands; chain with `&&`.
- Do not commit `.env`.