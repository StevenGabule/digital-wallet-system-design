import {
  CreateTableCommand,
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  type DynamoDBClient,
  ResourceInUseException,
  ResourceNotFoundException,
  type TimeToLiveStatus,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { ensureTable } from '../../../infra/bootstrap.ts';

vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dynamodb')>();
  // waitUntilTableExists would poll a real endpoint; the guards under test are what matter.
  // Everything else keeps class identity, so the `instanceof` branches are the real ones.
  return { ...actual, waitUntilTableExists: async () => ({ state: 'SUCCESS' }) };
});

const GOOD_TABLE = {
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
};

interface Script {
  ttlStatus?: TimeToLiveStatus;
  ttlAttribute?: string;
  createFails?: Error;
  updateFails?: Error;
  /** TTL description returned on the SECOND describe, after a failed update. */
  ttlAfterUpdate?: { status: TimeToLiveStatus; attribute: string };
  table?: Record<string, unknown>;
}

function recordingClient(script: Script) {
  const sent: string[] = [];
  let ttlDescribes = 0;
  const client = {
    async send(cmd: object) {
      sent.push(cmd.constructor.name);
      if (cmd instanceof CreateTableCommand && script.createFails !== undefined) {
        throw script.createFails;
      }
      if (cmd instanceof DescribeTableCommand) {
        return { Table: script.table ?? GOOD_TABLE };
      }
      if (cmd instanceof DescribeTimeToLiveCommand) {
        ttlDescribes += 1;
        if (ttlDescribes > 1 && script.ttlAfterUpdate !== undefined) {
          return {
            TimeToLiveDescription: {
              TimeToLiveStatus: script.ttlAfterUpdate.status,
              AttributeName: script.ttlAfterUpdate.attribute,
            },
          };
        }
        return {
          TimeToLiveDescription: {
            TimeToLiveStatus: script.ttlStatus ?? 'DISABLED',
            AttributeName: script.ttlAttribute ?? 'ttl',
          },
        };
      }
      if (cmd instanceof UpdateTimeToLiveCommand && script.updateFails !== undefined) {
        throw script.updateFails;
      }
      return {};
    },
    destroy() {},
  };
  return { client: client as unknown as DynamoDBClient, sent };
}

describe('ensureTable TTL guard', () => {
  it('enables TTL when it is DISABLED', async () => {
    const { client, sent } = recordingClient({ ttlStatus: 'DISABLED' });
    await ensureTable(client, 'T');
    expect(sent).toContain(UpdateTimeToLiveCommand.name);
  });

  it('does NOT re-send UpdateTimeToLive when TTL is already ENABLED on ttl', async () => {
    // Real DynamoDB answers a redundant UpdateTimeToLive with a ValidationException, which
    // the spec does not list as swallowed — so the second bootstrap run would fail. This is
    // the assertion the integration suite cannot make, because LocalStack tolerates it.
    const { client, sent } = recordingClient({ ttlStatus: 'ENABLED' });
    await ensureTable(client, 'T');
    expect(sent).not.toContain(UpdateTimeToLiveCommand.name);
  });

  it('accepts ENABLING on ttl without re-sending', async () => {
    const { client, sent } = recordingClient({ ttlStatus: 'ENABLING' });
    await ensureTable(client, 'T');
    expect(sent).not.toContain(UpdateTimeToLiveCommand.name);
  });

  it.each(['ENABLED', 'ENABLING'] as const)(
    'throws when TTL is %s on the WRONG attribute',
    async (ttlStatus) => {
      // Silently accepting this would leave every §4.5 idempotency record alive forever:
      // records carry a `ttl` attribute, and DynamoDB would be expiring `expiresAt`.
      const { client } = recordingClient({ ttlStatus, ttlAttribute: 'expiresAt' });
      await expect(ensureTable(client, 'T')).rejects.toThrow(/expiresAt/);
    },
  );

  it('throws rather than silently skipping when TTL is DISABLING', async () => {
    const { client } = recordingClient({ ttlStatus: 'DISABLING' });
    await expect(ensureTable(client, 'T')).rejects.toThrow(/DISABLING/);
  });

  it('tolerates a lost UpdateTimeToLive race when the outcome is already correct', async () => {
    // Two bootstraps in parallel both see DISABLED and both send the update; the loser gets
    // a ValidationException on real DynamoDB. An already-correct outcome is success.
    const { client } = recordingClient({
      ttlStatus: 'DISABLED',
      updateFails: new Error('ValidationException: TimeToLive is already enabled'),
      ttlAfterUpdate: { status: 'ENABLED', attribute: 'ttl' },
    });
    await expect(ensureTable(client, 'T')).resolves.toBeUndefined();
  });

  it('propagates the update error when the outcome is still wrong', async () => {
    const { client } = recordingClient({
      ttlStatus: 'DISABLED',
      updateFails: new Error('AccessDeniedException'),
      ttlAfterUpdate: { status: 'DISABLED', attribute: 'ttl' },
    });
    await expect(ensureTable(client, 'T')).rejects.toThrow('AccessDeniedException');
  });
});

describe('ensureTable shape verification', () => {
  it('swallows ResourceInUseException from CreateTable and continues', async () => {
    const inUse = new ResourceInUseException({ message: 'exists', $metadata: {} });
    const { client, sent } = recordingClient({ ttlStatus: 'ENABLED', createFails: inUse });
    await expect(ensureTable(client, 'T')).resolves.toBeUndefined();
    expect(sent).toContain(DescribeTimeToLiveCommand.name);
  });

  it('discriminates between SDK exception classes, not merely Error', async () => {
    // A sibling DynamoDB service exception must NOT be swallowed — otherwise the instanceof
    // narrowing is doing nothing.
    const notFound = new ResourceNotFoundException({ message: 'nope', $metadata: {} });
    const { client } = recordingClient({ createFails: notFound });
    await expect(ensureTable(client, 'T')).rejects.toBeInstanceOf(ResourceNotFoundException);
  });

  it('propagates any other CreateTable error', async () => {
    const { client } = recordingClient({ createFails: new Error('AccessDeniedException') });
    await expect(ensureTable(client, 'T')).rejects.toThrow('AccessDeniedException');
  });

  it.each([
    [
      'a composite key',
      {
        ...GOOD_TABLE,
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
      },
    ],
    ['PROVISIONED billing', { ...GOOD_TABLE, BillingModeSummary: { BillingMode: 'PROVISIONED' } }],
    [
      'a non-string pk',
      { ...GOOD_TABLE, AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'N' }] },
    ],
    ['a GSI', { ...GOOD_TABLE, GlobalSecondaryIndexes: [{ IndexName: 'gsi1' }] }],
  ])('rejects a pre-existing table with %s', async (_label, table) => {
    // Adopting a leftover table sight unseen would surface in section 09 as conditional
    // writes failing for reasons that look like application bugs.
    const inUse = new ResourceInUseException({ message: 'exists', $metadata: {} });
    const { client } = recordingClient({ ttlStatus: 'ENABLED', createFails: inUse, table });
    await expect(ensureTable(client, 'T')).rejects.toThrow(/does not match/);
  });
});
