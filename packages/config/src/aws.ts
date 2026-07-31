import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { KMSClient } from '@aws-sdk/client-kms';
import { S3Client } from '@aws-sdk/client-s3';
import { SNSClient } from '@aws-sdk/client-sns';
import { SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { AwsCredentialIdentity } from '@aws-sdk/types';
import { createClient, type RedisClientType } from 'redis';
import { getConfig } from './store.ts';

/**
 * THE ENTIRE LOCAL/CLOUD DIFFERENCE IN THE CODEBASE.
 *
 * `credentials: undefined` selects the SDK's default provider chain (an IAM role in cloud).
 * Both branches derive from the single switch, `AWS_ENDPOINT_URL`. No environment-name flag
 * and no environment-flavor predicate exists anywhere else — lint- and test-enforced.
 * (The banned spellings are deliberately not written out here: §6.6's grep test scans this
 * file's whole text, comments included.)
 *
 * `endpointUrl` is normalized to `undefined` for an empty value in env.ts, so
 * `!== undefined` and truthiness coincide; the explicit form is used everywhere so the
 * predicate has exactly one spelling.
 */
export function awsClientDefaults(): {
  region: string;
  endpoint: string | undefined;
  credentials: AwsCredentialIdentity | undefined;
} {
  const endpoint = getConfig().aws.endpointUrl;
  return {
    region: getConfig().aws.region,
    endpoint,
    credentials:
      endpoint !== undefined ? { accessKeyId: 'test', secretAccessKey: 'test' } : undefined,
  };
}

export type ClientConfig = { region: string } & Partial<{
  endpoint: string;
  credentials: AwsCredentialIdentity;
}>;

/**
 * `exactOptionalPropertyTypes` is on and the SDK declares `endpoint?`/`credentials?`, so an
 * explicit `undefined` is a type error — hence the conditional spread. The
 * `awsClientDefaults()` return type keeps its explicit `| undefined` members as spec'd.
 *
 * Exported so tests can assert what the factories actually consume rather than a sibling
 * function: a factory that quietly dropped the endpoint would otherwise pass.
 */
export function clientConfig(): ClientConfig {
  const { region, endpoint, credentials } = awsClientDefaults();
  return {
    region,
    // One predicate. `credentials` is non-undefined exactly when `endpoint` is, by the
    // construction above; keying on both would fail *open* to real AWS if they disagreed.
    ...(endpoint !== undefined ? { endpoint, credentials: credentials as AwsCredentialIdentity } : {}),
  };
}

/** forcePathStyle is S3-only — no other factory sets it. */
export function s3ClientConfig(): ClientConfig & { forcePathStyle: boolean } {
  const base = clientConfig();
  // Derived from the same value the client is built with, so the two cannot drift.
  return { ...base, forcePathStyle: base.endpoint !== undefined };
}

type Destroyable = { destroy(): void };

const awsClients = new Map<string, Destroyable>();
// The DynamoDBDocumentClient wraps a DynamoDBClient; `from()` sharing the inner client's
// socket teardown is an undocumented assumption, and resetConfig runs in a beforeEach
// across sections 04/06/09, so the inner client is tracked explicitly rather than trusted.
const extraDestroyables: Destroyable[] = [];
let redisClient: RedisClientType | undefined;

function memo<T extends Destroyable>(key: string, make: () => T): T {
  const existing = awsClients.get(key);
  if (existing !== undefined) return existing as T;
  const created = make();
  awsClients.set(key, created);
  return created;
}

export function dynamoDoc(): DynamoDBDocumentClient {
  return memo('dynamoDoc', () => {
    const inner = new DynamoDBClient(clientConfig());
    extraDestroyables.push(inner);
    return DynamoDBDocumentClient.from(inner);
  });
}

export function eventBridge(): EventBridgeClient {
  return memo('eventBridge', () => new EventBridgeClient(clientConfig()));
}

export function s3(): S3Client {
  return memo('s3', () => new S3Client(s3ClientConfig()));
}

export function sqs(): SQSClient {
  return memo('sqs', () => new SQSClient(clientConfig()));
}

export function sns(): SNSClient {
  return memo('sns', () => new SNSClient(clientConfig()));
}

/** Split 03 §6.3 — envelope encryption of CIP records. LocalStack `kms` via the one switch. */
export function kms(): KMSClient {
  return memo('kms', () => new KMSClient(clientConfig()));
}

/**
 * §12.1/R10. Explicitly NOT part of the AWS switch — it never consults AWS_ENDPOINT_URL.
 * Not connected eagerly: the lifecycle belongs to the consumer (split 12).
 */
export function redis(): RedisClientType {
  redisClient ??= createClient({ url: getConfig().redisUrl }) as RedisClientType;
  return redisClient;
}

/**
 * Disposal is ATOMIC: the registries are emptied before anything is destroyed, and each
 * teardown is isolated. A single throwing `destroy()` must not leave the process holding
 * memoized, dead clients built against the previous endpoint — that is the §12.14 failure
 * mode with a crash on top.
 *
 * Safe whether or not `connect()` was ever called.
 */
export async function disposeClients(): Promise<void> {
  const clients = [...awsClients.values(), ...extraDestroyables];
  awsClients.clear();
  extraDestroyables.length = 0;
  const r = redisClient;
  redisClient = undefined;

  for (const client of clients) {
    try {
      client.destroy();
    } catch {
      // Already torn down; the registry is what matters and it is already empty.
    }
  }

  if (r !== undefined && r.isOpen) {
    // disconnect(), not quit(): quit() drains pending commands and waits for the server's
    // reply, so a client mid-reconnect would hang a beforeEach rather than fail it.
    try {
      await r.disconnect();
    } catch {
      // Nothing left to close.
    }
  }
}
