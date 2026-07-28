import { randomUUID } from 'node:crypto';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  ResourceNotFoundException,
  UpdateTimeToLiveCommand,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import { clientConfig, initConfig, resetConfigWith } from '@app/config';
import { afterAll, beforeAll } from 'vitest';

/**
 * TWIN of `ensureTable` in `infra/bootstrap.ts` — same §3.3 shape (pk HASH S,
 * PAY_PER_REQUEST, TTL on `ttl`). The duplication is deliberate: `@app/test-support`'s index
 * may export only §4.7's surface (DoD 2), so a shared helper has no legal public home. Keep
 * both copies tiny, and change them together.
 */
function control(): DynamoDBClient {
  // clientConfig() is the sanctioned single-predicate builder. Re-deriving endpoint and
  // credentials locally and keying on both would fail *open* — a helper that quietly
  // created and deleted tables in REAL AWS.
  return new DynamoDBClient(clientConfig());
}

/**
 * Describe-scope helper: wires its own beforeAll/afterAll and returns a handle whose
 * `tableName` is a lazy getter — the name does not exist until beforeAll has run.
 *
 * ORDERING CONTRACT: this hook re-points `IDEMPOTENCY_TABLE`, so a consumer must not read
 * `getConfig().idempotency.tableName` from a *sibling* `beforeAll` — read it from the
 * handle, or from inside a test body. `vitest.config.ts` pins `sequence.hooks: 'list'` so
 * sibling hooks run in registration order rather than concurrently, but reading through the
 * handle is what makes the dependency explicit.
 */
export function useTestDynamoTable(): { readonly tableName: string } {
  // `created` is set the moment the name is minted, so a failure anywhere in beforeAll still
  // leaves afterAll something to delete — LocalStack persists state in a volume, and a leak
  // per failed run accumulates forever. `ready` gates the public getter.
  let created: string | undefined;
  let ready: string | undefined;
  let previousTable: string | undefined;

  beforeAll(async () => {
    // Self-sufficient: a fresh vitest worker has not initialized config, and clientConfig()
    // needs it. Memoized, so this is a no-op when a suite already did.
    const config = await initConfig();
    previousTable = config.idempotency.tableName;

    // randomUUID, not Math.random().toString(36): the latter drops trailing base-36 zeros
    // and can yield a short — even empty — suffix.
    const name = `IdempotencyKeys_test_${randomUUID().replaceAll('-', '')}`;
    created = name;

    const ddb = control();
    try {
      await ddb.send(
        new CreateTableCommand({
          TableName: name,
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      );
      await waitUntilTableExists({ client: ddb, maxWaitTime: 60 }, { TableName: name });
      await ddb.send(
        new UpdateTimeToLiveCommand({
          TableName: name,
          TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
        }),
      );
    } finally {
      ddb.destroy();
    }

    // Re-point the config. This takes effect ONLY because resetConfig also disposes every
    // memoized AWS client (§12.14) — otherwise a client built against the old table name
    // would survive and the override would silently not apply. resetConfigWith merges
    // internally: test-support's src/** is lint-banned from process.env.
    await resetConfigWith({ IDEMPOTENCY_TABLE: name });
    ready = name;
  });

  afterAll(async () => {
    const name = created;
    created = undefined;
    ready = undefined;

    // Restore the previous table name. Per-file worker isolation covers cross-file leakage,
    // but not a second describe in the same file running against a deleted table.
    if (previousTable !== undefined) {
      await resetConfigWith({ IDEMPOTENCY_TABLE: previousTable });
      previousTable = undefined;
    }

    if (name === undefined) return;
    const ddb = control();
    try {
      await ddb.send(new DeleteTableCommand({ TableName: name }));
    } catch (e) {
      // A table that never got created is not a teardown failure.
      if (!(e instanceof ResourceNotFoundException)) throw e;
    } finally {
      ddb.destroy();
    }
  });

  return {
    get tableName(): string {
      if (ready === undefined) {
        throw new Error('useTestDynamoTable().tableName read before beforeAll ran');
      }
      return ready;
    },
  };
}
