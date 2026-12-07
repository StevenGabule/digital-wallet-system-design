import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  awsClientDefaults,
  clientConfig,
  disposeConfig,
  dynamoDoc,
  eventBridge,
  redis,
  resetConfig,
  s3,
  s3ClientConfig,
  sns,
  sqs,
} from '../src/index.ts';

const BASE: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:55433/wallet',
  AUTH_JWT_SECRET: 'x'.repeat(32),
  QR_SIGNING_SECRET: 'x'.repeat(32),
  KYC_FINGERPRINT_KEY: 'x'.repeat(32),
  RAIL_WEBHOOK_SECRET: 'x'.repeat(32),
  CARD_ISSUING_WEBHOOK_SECRET: 'x'.repeat(32),
};
const LOCAL: NodeJS.ProcessEnv = { ...BASE, AWS_ENDPOINT_URL: 'http://127.0.0.1:54567' };

beforeEach(async () => {
  await disposeConfig();
});
afterEach(async () => {
  await disposeConfig();
});

describe('awsClientDefaults is the entire local/cloud difference', () => {
  it('AWS_ENDPOINT_URL unset → no endpoint, no credentials (SDK default provider chain)', async () => {
    await resetConfig(BASE);
    expect(awsClientDefaults()).toEqual({
      region: 'us-east-1',
      endpoint: undefined,
      credentials: undefined,
    });
  });

  it('AWS_ENDPOINT_URL set → the endpoint and the static test/test pair', async () => {
    await resetConfig(LOCAL);
    expect(awsClientDefaults()).toEqual({
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:54567',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    });
  });

  it('NOTHING else differs between the two returns', async () => {
    await resetConfig(BASE);
    const cloud = awsClientDefaults();
    await resetConfig(LOCAL);
    const local = awsClientDefaults();
    expect(Object.keys(cloud).sort()).toEqual(Object.keys(local).sort());
    const differing = Object.keys(cloud).filter(
      (k) =>
        JSON.stringify(cloud[k as keyof typeof cloud]) !==
        JSON.stringify(local[k as keyof typeof local]),
    );
    expect(differing.sort()).toEqual(['credentials', 'endpoint']);
  });

  it('tracks AWS_REGION', async () => {
    await resetConfig({ ...LOCAL, AWS_REGION: 'ap-southeast-1' });
    expect(awsClientDefaults().region).toBe('ap-southeast-1');
  });
});

describe('every factory consumes the switch (not just a sibling function)', () => {
  it('clientConfig carries the endpoint AND credentials together, or neither', async () => {
    await resetConfig(LOCAL);
    expect(clientConfig()).toEqual({
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:54567',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    });
    await resetConfig(BASE);
    // exactOptionalPropertyTypes: the keys must be ABSENT, not explicitly undefined.
    expect(clientConfig()).toEqual({ region: 'us-east-1' });
    expect(Object.keys(clientConfig())).toEqual(['region']);
  });

  it.each([
    ['dynamoDoc', () => dynamoDoc()],
    ['eventBridge', () => eventBridge()],
    ['s3', () => s3()],
    ['sqs', () => sqs()],
    ['sns', () => sns()],
  ])('%s is actually built with the endpoint when one is configured', async (_n, make) => {
    await resetConfig(LOCAL);
    const endpoint = make().config.endpoint;
    expect(endpoint, 'the factory dropped the endpoint').toBeDefined();
    const resolved = await endpoint!();
    expect(`${resolved.protocol}//${resolved.hostname}:${resolved.port}`).toBe(
      'http://127.0.0.1:54567',
    );
  });

  it.each([
    ['dynamoDoc', () => dynamoDoc()],
    ['eventBridge', () => eventBridge()],
    ['s3', () => s3()],
    ['sqs', () => sqs()],
    ['sns', () => sns()],
  ])('%s resolves the configured region', async (_n, make) => {
    await resetConfig({ ...LOCAL, AWS_REGION: 'ap-southeast-1' });
    expect(await make().config.region()).toBe('ap-southeast-1');
  });
});

describe('forcePathStyle is S3-only', () => {
  it('the s3 client itself receives it', async () => {
    await resetConfig(LOCAL);
    expect(await s3().config.forcePathStyle).toBe(true);
    await resetConfig(BASE);
    expect(await s3().config.forcePathStyle).toBe(false);
  });

  it('is true when the endpoint is set', async () => {
    await resetConfig(LOCAL);
    expect(s3ClientConfig().forcePathStyle).toBe(true);
  });

  it('is false when the endpoint is unset', async () => {
    await resetConfig(BASE);
    expect(s3ClientConfig().forcePathStyle).toBe(false);
  });

  it('no other factory config carries it', async () => {
    await resetConfig(LOCAL);
    expect(awsClientDefaults()).not.toHaveProperty('forcePathStyle');
  });
});

describe('memoization', () => {
  it('every factory returns one instance per process', async () => {
    await resetConfig(LOCAL);
    expect(dynamoDoc()).toBe(dynamoDoc());
    expect(eventBridge()).toBe(eventBridge());
    expect(s3()).toBe(s3());
    expect(sqs()).toBe(sqs());
    expect(sns()).toBe(sns());
    expect(redis()).toBe(redis());
  });
});

describe('redis() is not part of the AWS switch (§12.1/R10)', () => {
  it('is built from REDIS_URL and ignores AWS_ENDPOINT_URL', async () => {
    await resetConfig({ ...BASE, REDIS_URL: 'redis://127.0.0.1:56380' });
    const withoutAws = redis();
    await resetConfig({ ...LOCAL, REDIS_URL: 'redis://127.0.0.1:56380' });
    const withAws = redis();
    expect(withoutAws).not.toBe(withAws); // reset disposed the first
    expect(withAws.options?.url).toBe('redis://127.0.0.1:56380');
  });

  it('tracks REDIS_URL', async () => {
    await resetConfig({ ...BASE, REDIS_URL: 'redis://elsewhere:6379' });
    expect(redis().options?.url).toBe('redis://elsewhere:6379');
  });

  it('is not connected eagerly — lifecycle belongs to the consumer', async () => {
    await resetConfig(BASE);
    expect(redis().isOpen).toBe(false);
  });
});

describe('resetConfig disposes every memoized client (§12.14)', () => {
  it('a changed IDEMPOTENCY_TABLE is not shadowed by a stale memo', async () => {
    // Section 04's useTestDynamoTable, 06's OUTBOX_CLAIM_TIMEOUT_MS override and 09's
    // store-unavailable suite all depend on exactly this.
    await resetConfig({ ...LOCAL, IDEMPOTENCY_TABLE: 'First' });
    const first = dynamoDoc();
    const afterReset = await resetConfig({ ...LOCAL, IDEMPOTENCY_TABLE: 'Second' });
    expect(afterReset.idempotency.tableName).toBe('Second');
    expect(dynamoDoc()).not.toBe(first);
  });

  it('a changed AWS_ENDPOINT_URL is not shadowed by a stale memo', async () => {
    await resetConfig(LOCAL);
    const localDoc = dynamoDoc();
    const localBus = eventBridge();
    await resetConfig(BASE);
    expect(awsClientDefaults().endpoint).toBeUndefined();
    expect(dynamoDoc()).not.toBe(localDoc);
    expect(eventBridge()).not.toBe(localBus);
  });

  it('destroys EVERY AWS client it drops, not just the first', async () => {
    await resetConfig(LOCAL);
    const made = [dynamoDoc(), eventBridge(), s3(), sqs(), sns()];
    const destroyed = new Set<number>();
    made.forEach((client, i) => {
      const original = client.destroy.bind(client);
      client.destroy = () => {
        destroyed.add(i);
        original();
      };
    });
    await resetConfig(LOCAL);
    expect([...destroyed].sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it('a throwing destroy() still leaves the registry empty (disposal is atomic)', async () => {
    await resetConfig(LOCAL);
    const bus = eventBridge();
    const doc = dynamoDoc();
    bus.destroy = () => {
      throw new Error('already torn down');
    };
    // The reset must not reject, and must not leave the dead clients memoized.
    await expect(resetConfig(LOCAL)).resolves.toBeDefined();
    expect(eventBridge()).not.toBe(bus);
    expect(dynamoDoc()).not.toBe(doc);
  });

  it('disposing a redis client that was never connected is safe', async () => {
    await resetConfig(BASE);
    const client = redis();
    expect(client.isOpen).toBe(false);
    await expect(resetConfig(BASE)).resolves.toBeDefined();
  });

  it('disposes a redis client that WAS connected, without waiting on a drain', async () => {
    await resetConfig(BASE);
    const client = redis();
    let disconnected = false;
    let quitCalled = false;
    Object.defineProperty(client, 'isOpen', { get: () => true, configurable: true });
    client.disconnect = async () => {
      disconnected = true;
    };
    client.quit = async () => {
      // quit() drains pending commands and waits for the server's reply — it would hang a
      // beforeEach against a client mid-reconnect. Teardown must use disconnect().
      quitCalled = true;
      return 'OK';
    };
    await resetConfig(BASE);
    expect(disconnected).toBe(true);
    expect(quitCalled).toBe(false);
    expect(redis()).not.toBe(client);
  });

  it('a redis disconnect that throws does not fail the reset', async () => {
    await resetConfig(BASE);
    const client = redis();
    Object.defineProperty(client, 'isOpen', { get: () => true, configurable: true });
    client.disconnect = async () => {
      throw new Error('socket already gone');
    };
    await expect(resetConfig(BASE)).resolves.toBeDefined();
  });
});
