import {
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import {
  DescribeEventBusCommand,
  EventBridgeClient,
  ListEventBusesCommand,
} from '@aws-sdk/client-eventbridge';
import { clientConfig, getConfig, initConfig } from '@app/config';
import { beforeAll, describe, expect, it } from 'vitest';
import { bootstrap } from '../../../infra/bootstrap.ts';



describe('bootstrap()', () => {
  beforeAll(async () => {
    await initConfig();
    await bootstrap();
  });

  it('creates the idempotency table with the §3.3 control-plane shape', async () => {
    const ddb = new DynamoDBClient(clientConfig());
    const name = getConfig().idempotency.tableName;
    const { Table } = await ddb.send(new DescribeTableCommand({ TableName: name }));
    expect(Table?.TableName).toBe(name);
    expect(Table?.KeySchema).toEqual([{ AttributeName: 'pk', KeyType: 'HASH' }]);
    expect(Table?.AttributeDefinitions).toEqual([{ AttributeName: 'pk', AttributeType: 'S' }]);
    expect(Table?.BillingModeSummary?.BillingMode).toBe('PAY_PER_REQUEST');
    expect(Table?.GlobalSecondaryIndexes ?? []).toHaveLength(0);
    ddb.destroy();
  });

  it('enables TTL on the ttl attribute', async () => {
    const ddb = new DynamoDBClient(clientConfig());
    const out = await ddb.send(
      new DescribeTimeToLiveCommand({ TableName: getConfig().idempotency.tableName }),
    );
    expect(out.TimeToLiveDescription?.TimeToLiveStatus).toMatch(/^(ENABLED|ENABLING)$/);
    expect(out.TimeToLiveDescription?.AttributeName).toBe('ttl');
    ddb.destroy();
  });

  it('creates the event bus', async () => {
    // The whole reason this section precedes the outbox: LocalStack answers PutEvents
    // against a NONEXISTENT bus with FailedEntryCount: 0, so an outbox test running before
    // the bus existed would mark rows published while publishing nothing.
    const bus = new EventBridgeClient(clientConfig());
    const name = getConfig().outbox.busName;
    const out = await bus.send(new DescribeEventBusCommand({ Name: name }));
    expect(out.Name).toBe(name);
    bus.destroy();
  });

  it('is a no-op on a second run: throws nothing and replaces nothing', async () => {
    const ddb = new DynamoDBClient(clientConfig());
    const tableName = getConfig().idempotency.tableName;
    const before = await ddb.send(new DescribeTableCommand({ TableName: tableName }));

    await expect(bootstrap()).resolves.toBeUndefined();
    await expect(bootstrap()).resolves.toBeUndefined();

    // Identity, not a ListTables count: a re-created table would get a new TableId and
    // CreationDateTime. (ListTables is also capped at 100 names per page, so a volume full
    // of leftover test tables could push the real one off the first page.)
    const after = await ddb.send(new DescribeTableCommand({ TableName: tableName }));
    expect(after.Table?.TableId).toBe(before.Table?.TableId);
    expect(after.Table?.CreationDateTime?.getTime()).toBe(
      before.Table?.CreationDateTime?.getTime(),
    );

    // TTL survives the repeat run — the describe-first guard means UpdateTimeToLive is not
    // re-sent, which would otherwise throw a ValidationException on real DynamoDB.
    const ttl = await ddb.send(new DescribeTimeToLiveCommand({ TableName: tableName }));
    expect(ttl.TimeToLiveDescription?.TimeToLiveStatus).toMatch(/^(ENABLED|ENABLING)$/);
    expect(ttl.TimeToLiveDescription?.AttributeName).toBe('ttl');
    ddb.destroy();

    const bus = new EventBridgeClient(clientConfig());
    const busName = getConfig().outbox.busName;
    const { EventBuses = [] } = await bus.send(new ListEventBusesCommand({ NamePrefix: busName }));
    expect(EventBuses.filter((b) => b.Name === busName)).toHaveLength(1);
    bus.destroy();
  });
});
