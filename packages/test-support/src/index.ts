/**
 * `@app/test-support` — dev-only. ESLint fences it to `*.test.ts`, `**​/test/**` and
 * `infra/**`; nothing under a package's `src/` may import it.
 *
 * The index tracks spec §4.7's surface and grows one section at a time. Deviations recorded
 * here for the DoD-2 audit:
 *   - `disposeConfig` is re-exported alongside §4.7's `resetConfig`. It is the
 *     leave-uninitialized half of the same mechanism, needed by suites that assert
 *     boot-failure behaviour.
 */
export { disposeConfig, resetConfig } from '@app/config';
export { useTestDynamoTable } from './dynamo.ts';
export { type TestDb, useTestSchema } from './use-test-schema.ts';
export { capturingPublisher, drainOutbox, waitFor } from './outbox.ts';
export { asReplicaSession } from './replica.ts';
export { authHeader, idempotencyHeader, useTestServer } from './use-test-server.ts';
