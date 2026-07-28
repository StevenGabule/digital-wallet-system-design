import {
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  DynamoDBClient,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';
import { clientConfig, getConfig } from '@app/config';
import { afterAll, describe, expect, it } from 'vitest';
import { useTestDynamoTable } from '../src/index.ts';

function ddb() {
  return new DynamoDBClient(clientConfig());
}

let created = '';

describe('useTestDynamoTable', () => {
  const table = useTestDynamoTable();

  // A describe body executes during collection, strictly before any beforeAll — so this is
  // an honest read of the handle in its pre-beforeAll state.
  let earlyRead: unknown;
  try {
    void table.tableName;
  } catch (e) {
    earlyRead = e;
  }

  it('throws if tableName is read before beforeAll has run', () => {
    expect(earlyRead).toBeInstanceOf(Error);
    expect(String(earlyRead)).toMatch(/beforeAll/);
  });

  it('mints a suite-private table and re-points the config at it', () => {
    created = table.tableName;
    expect(created).not.toBe('IdempotencyKeys');
    expect(created).toMatch(/^IdempotencyKeys_test_[0-9a-f]{32}$/);
    // This only holds because resetConfig also disposes the memoized clients (§12.14).
    expect(getConfig().idempotency.tableName).toBe(created);
  });

  it('creates it with the same shape bootstrap uses', async () => {
    const client = ddb();
    const { Table } = await client.send(new DescribeTableCommand({ TableName: table.tableName }));
    expect(Table?.KeySchema).toEqual([{ AttributeName: 'pk', KeyType: 'HASH' }]);
    expect(Table?.AttributeDefinitions).toEqual([{ AttributeName: 'pk', AttributeType: 'S' }]);
    expect(Table?.BillingModeSummary?.BillingMode).toBe('PAY_PER_REQUEST');
    expect(Table?.TableStatus).toBe('ACTIVE');
    const ttl = await client.send(new DescribeTimeToLiveCommand({ TableName: table.tableName }));
    expect(ttl.TimeToLiveDescription?.TimeToLiveStatus).toMatch(/^(ENABLED|ENABLING)$/);
    expect(ttl.TimeToLiveDescription?.AttributeName).toBe('ttl');
    client.destroy();
  });
});

// File-scope, so it runs after the inner suite's own afterAll has deleted the table.
// LocalStack persists state in a volume; a leaked table would accumulate across runs.
afterAll(async () => {
  expect(created).not.toBe('');
  const client = ddb();
  await expect(client.send(new DescribeTableCommand({ TableName: created }))).rejects.toBeInstanceOf(
    ResourceNotFoundException,
  );
  client.destroy();
});
