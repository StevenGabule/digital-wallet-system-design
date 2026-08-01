/**
 * Creates the two LocalStack-hosted resources every later integration test assumes exist:
 * the `IdempotencyKeys` DynamoDB table (TTL on `ttl`) and the `wallet-events` EventBridge
 * bus. Re-running it is a no-op.
 *
 * This runs BEFORE the outbox section for a reason: LocalStack answers `PutEvents` against
 * a NONEXISTENT bus with `FailedEntryCount: 0`. An outbox test running before the bus
 * existed would mark rows published while publishing nothing — green tests, zero delivery.
 */
import { pathToFileURL } from 'node:url';
import {
  CreateTableCommand,
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  DynamoDBClient,
  ResourceInUseException,
  type TableDescription,
  UpdateTimeToLiveCommand,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import { CreateEventBusCommand, ResourceAlreadyExistsException } from '@aws-sdk/client-eventbridge';
import { clientConfig, disposeConfig, eventBridge, getConfig, initConfig } from '@app/config';
import { log } from '@app/core';
import { ensureHotWriteQueues } from '@app/hot-accounts';
import { ensureKycResources } from '@app/kyc';
import { ensureSettlementBucket } from '@app/rails';

const TABLE_ACTIVE_TIMEOUT_SEC = 60;
const TTL_ATTRIBUTE = 'ttl';

/**
 * The config surface only exposes `dynamoDoc()` (a Document client); CreateTable and friends
 * want the base client. `clientConfig()` is the sanctioned single-predicate builder — never
 * re-derive the endpoint/credentials pair locally, because keying on both fails *open* to
 * real AWS if they ever disagree.
 */
function dynamoControlPlane(): DynamoDBClient {
  return new DynamoDBClient(clientConfig());
}

/**
 * Swallowing ResourceInUseException means an EXISTING table is accepted sight unseen. A
 * table left over from an earlier spec revision — composite key, PROVISIONED billing — would
 * be silently adopted, and section 09's conditional writes would then fail for reasons that
 * look like application bugs. Verify the shape and fail loudly instead.
 */
function assertTableShape(table: TableDescription, tableName: string): void {
  const keySchema = table.KeySchema ?? [];
  const attrs = table.AttributeDefinitions ?? [];
  const billing = table.BillingModeSummary?.BillingMode;
  const problems: string[] = [];
  if (
    keySchema.length !== 1 ||
    keySchema[0]?.AttributeName !== 'pk' ||
    keySchema[0]?.KeyType !== 'HASH'
  ) {
    problems.push(`key schema is ${JSON.stringify(keySchema)}, expected a single pk HASH`);
  }
  if (attrs.length !== 1 || attrs[0]?.AttributeName !== 'pk' || attrs[0]?.AttributeType !== 'S') {
    problems.push(`attribute definitions are ${JSON.stringify(attrs)}, expected pk:S`);
  }
  if (billing !== undefined && billing !== 'PAY_PER_REQUEST') {
    problems.push(`billing mode is ${billing}, expected PAY_PER_REQUEST`);
  }
  if ((table.GlobalSecondaryIndexes ?? []).length > 0) {
    problems.push('table has global secondary indexes, expected none');
  }
  if (problems.length > 0) {
    throw new Error(
      `existing table "${tableName}" does not match the §3.3 shape: ${problems.join('; ')}`,
    );
  }
}

async function describeTable(ddb: DynamoDBClient, tableName: string): Promise<TableDescription> {
  const { Table } = await ddb.send(new DescribeTableCommand({ TableName: tableName }));
  if (Table === undefined) throw new Error(`DescribeTable returned no table for "${tableName}"`);
  return Table;
}

/**
 * Describe first: UpdateTimeToLive on an already-enabled table throws a ValidationException
 * that the spec does NOT list as swallowed. Checking the *attribute name* as well as the
 * status matters — TTL enabled on some other attribute would let every idempotency record
 * live forever, silently unenforcing §4.5's 48-hour expiry.
 */
async function ensureTtl(ddb: DynamoDBClient, tableName: string): Promise<void> {
  const describe = async () =>
    (await ddb.send(new DescribeTimeToLiveCommand({ TableName: tableName })))
      .TimeToLiveDescription;

  const current = await describe();
  const status = current?.TimeToLiveStatus;

  if (status === 'ENABLED' || status === 'ENABLING') {
    if (current?.AttributeName !== TTL_ATTRIBUTE) {
      throw new Error(
        `table "${tableName}" has TTL on "${current?.AttributeName}", expected "${TTL_ATTRIBUTE}"`,
      );
    }
    return;
  }
  if (status === 'DISABLING') {
    throw new Error(`table "${tableName}" is mid-DISABLING its TTL; re-run once it settles`);
  }

  try {
    await ddb.send(
      new UpdateTimeToLiveCommand({
        TableName: tableName,
        TimeToLiveSpecification: { AttributeName: TTL_ATTRIBUTE, Enabled: true },
      }),
    );
  } catch (e) {
    // Two bootstraps in parallel both see DISABLED and both send the update; the loser gets
    // a ValidationException. Re-describe: an already-correct outcome is success.
    const after = await describe();
    const settled =
      (after?.TimeToLiveStatus === 'ENABLED' || after?.TimeToLiveStatus === 'ENABLING') &&
      after.AttributeName === TTL_ATTRIBUTE;
    if (!settled) throw e;
  }
}

/**
 * Exported for the unit test: the describe-first TTL guard is what makes a repeat run a
 * no-op on real DynamoDB, and LocalStack does NOT reproduce the ValidationException that a
 * redundant UpdateTimeToLive raises there — so the integration suite cannot observe the
 * guard and a unit test with a recording client has to.
 */
export async function ensureTable(ddb: DynamoDBClient, tableName: string): Promise<void> {
  try {
    await ddb.send(
      new CreateTableCommand({
        TableName: tableName,
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        // DynamoDB is schemaless beyond the key; the data attributes are section 09's.
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    );
  } catch (e) {
    // The only swallowed table error. Anything else must fail the script loudly.
    if (!(e instanceof ResourceInUseException)) throw e;
  }

  // UpdateTimeToLive on a CREATING table fails.
  await waitUntilTableExists(
    { client: ddb, maxWaitTime: TABLE_ACTIVE_TIMEOUT_SEC },
    { TableName: tableName },
  );

  assertTableShape(await describeTable(ddb, tableName), tableName);
  await ensureTtl(ddb, tableName);
}

async function ensureBus(busName: string): Promise<void> {
  try {
    await eventBridge().send(new CreateEventBusCommand({ Name: busName }));
  } catch (e) {
    // The only swallowed bus error.
    if (!(e instanceof ResourceAlreadyExistsException)) throw e;
  }
}

export async function bootstrap(): Promise<void> {
  await initConfig(); // memoized; a no-op if the process already initialized
  const { idempotency, outbox } = getConfig();

  const ddb = dynamoControlPlane();
  try {
    await ensureTable(ddb, idempotency.tableName);
  } finally {
    ddb.destroy();
  }
  await ensureBus(outbox.busName);
  // Split 03: KMS PII key + KYC documents bucket, same idempotent posture.
  await ensureKycResources();
  // Split 04: the settlement-files bucket.
  await ensureSettlementBucket();
  // Split 12: the hot-write FIFO queue pair.
  await ensureHotWriteQueues();

  log.info({ table: idempotency.tableName, bus: outbox.busName }, 'bootstrap complete');
}

// Run when executed directly; importable without side effects. pathToFileURL, not manual
// string concatenation: a repo path containing '#' or '?' would truncate as fragment/query
// and the guard would silently no-op, exiting 0 having done nothing.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  bootstrap()
    .catch((e: unknown) => {
      log.error({ err: e }, 'bootstrap failed');
      process.exitCode = 1;
    })
    .finally(() => disposeConfig());
}
