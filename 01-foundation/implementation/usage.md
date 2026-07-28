# Split 01 — Foundation: Usage Guide

Nine packages and two services. No build step: Node ≥ 24.12 runs `.ts` natively, so
relative imports carry the `.ts` extension and types-only imports use `import type`.

## Quick start

```bash
npm install
npm run infra:up          # Compose stack; copies .env.example -> .env if absent
npm run infra:bootstrap   # DynamoDB table + EventBridge bus
npm run db:migrate        # Postgres migrations
npm run verify            # typecheck + lint + smoke + tests
```

`npm run infra:up` waits for all four services to report healthy. OpenSearch has a
~45-60 s cold start; the wait is normal.

Local ports (all bound to `127.0.0.1`): Postgres `55433`, LocalStack `54567`,
Redis `56380`, OpenSearch `59201`.

## Running the services

```bash
npm run start:api               # Fastify server
npm run start:outbox-publisher  # polls outbox_events -> EventBridge
```

Both launch with `node --env-file=.env`. `.env` is gitignored.

## Test commands

| Command | What it runs |
|---|---|
| `npm test` | everything (47 files, 452 tests) |
| `npm run test:unit` | unit project only — never sees `.env`, so it cannot silently bind to the live stack |
| `npm run test:int` | integration only; needs the Compose stack up, bootstrapped and migrated |
| `npm run test:m3` | the idempotency race gate, 50 consecutive invocations |
| `npm run verify` | `typecheck && lint && smoke && test`, sequential |

Integration suites are named `*.int.test.ts`. Anything else is a unit test.

## The five primitives a downstream split composes

`test/dod12-fixture.int.test.ts` is the worked example — copy its shape.

```ts
import { Money, newId } from '@app/core';
import { withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { type Principal, requireAuth, requireScopes } from '@app/auth';
import { idempotent } from '@app/idempotency';
import type { FastifyPluginAsync } from 'fastify';

export const routes: FastifyPluginAsync = async (fastify) => {
  fastify.post(
    '/transfer',
    { preHandler: [requireScopes('wallet:write'), idempotent()] },
    async (request) => {
      const principal: Principal = requireAuth(request);
      const amount = Money.parse((request.body as { amountMinor: number }).amountMinor);
      const fee = Money.percentOfBps(amount, 250);

      await withTransaction(async (tx) => {
        // ... ledger writes on tx ...
        await enqueueEvent(tx, {
          type: 'transfer.completed',          // <aggregate>.<past-tense-verb>
          aggregateId: newId('txn'),
          payload: { userId: principal.userId, netMinor: Money.sub(amount, fee) },
        });
      });

      return { ok: true };
    },
  );
};
```

Mount it with `buildServer({ routes })` from `@app/http`.

## API reference

### `@app/core`
`Money` (integer cents, branded; `parse`/`add`/`sub`/`mulInt`/`percentOfBps`/`allocate`/
`format`/`sum`/`cmp`; **no division, no `fromFloat`** — those are how floats get in);
`MONEY_MAX`/`MONEY_MIN`/`MoneyError`; `newId`/`isId`/`ID_PREFIXES`; `AppError` and the
`ValidationError`/`NotFoundError`/`ConflictError`/`ForbiddenError`/`UnauthenticatedError`
family plus `toErrorBody`; `runWithContext`/`currentContext`/`correlationId`;
`createLogger`/`log`/`REDACT_PATHS`; `counter`/`gauge`/`emitMetrics`/`startMetricsEmitter`;
`canonicalJson`/`bodyHash`/`sha256Hex`.

### `@app/config`
`initConfig`/`getConfig`/`resetConfig`/`disposeConfig`; AWS client factories
(`awsClientDefaults`, DynamoDB/EventBridge/S3/SNS/SQS/Redis). **`AWS_ENDPOINT_URL` is the
only local/cloud switch in the codebase** — `packages/config/src/env.ts` is the only file
allowed to read `process.env`, and three mechanisms enforce it (two ESLint fences plus
`aws-endpoint-url-only.test.ts`).

### `@app/db`
`withTransaction(fn, { isolation })` — retries `40001`/`40P01`, distinguishes `TxRolledBack`
from `TxInDoubt`, throws on nesting, and forbids external awaits inside the callback;
`getPool`/`query`/`closePool`/`setPoolOverride` (the last is the test seam, lint-fenced to
`@app/test-support`); `migrate`.

### `@app/outbox`
`enqueueEvent(tx, { type, aggregateId, payload })` — the **only** way any split produces a
domain event. Takes a nominal `Tx`, so `enqueueEvent(pool, …)` is a compile error. Validates
before the insert so a bad event never aborts your ledger transaction. Also
`runPublisher`/`publisherTick`/`sweepPublished`/`sampleOutboxLag`, and `setPublisher` (test
seam).

### `@app/auth`
`Principal`; `signToken`/`verifyToken`; `authPlugin` (decorates `request.principal`);
`requireAuth` (narrows to `Principal`); `requireScopes(...scopes)`; `SCOPES`.

### `@app/idempotency`
`idempotent()` — the preHandler implementing the M3 protocol; `dynamoIdempotencyStore`;
`IDEMPOTENCY_TTL_SECONDS` (48 h); `setIdempotencyDisposition`. Records are keyed
`"{userId}#{key}"`, so one user's key cannot collide with another's.

### `@app/http`
`buildServer({ routes })`; `requestContextPlugin`; `errorHandler`/`notFoundHandler`;
`healthzRoutes`.

### `@app/clock`
Injectable time. Never call `Date.now()` directly in a package.

### `@app/test-support` (dev-only — lint-fenced out of every `src/`)
`useTestSchema()` (schema per suite, `TRUNCATE` between tests, real COMMITs — there is
deliberately **no** `withRollback`); `useTestDynamoTable()`; `useTestServer(routes)` (boots
the real `buildServer`); `authHeader()`/`idempotencyHeader()`; `capturingPublisher`/
`drainOutbox`/`waitFor`.

## Known issues

- `packages/http/test/envelope.int.test.ts`'s "oversized body → 413" case is flaky under
  cold-cache full-suite load. Observed once, not reproduced across two subsequent full runs.
  Diagnosis pending in section 08.
- `npm audit` reports 5 high-severity advisories, all one `brace-expansion` DoS reaching
  `eslint` transitively. devDependency only, no runtime exposure; the remedy is a breaking
  `eslint@10` major.
