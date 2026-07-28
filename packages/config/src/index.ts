import { disposeClients } from './aws.ts';
import type { Config } from './env.ts';
import { clearConfig, initConfig as initConfigWithOptions } from './store.ts';

export type { Config, SecretResolver } from './env.ts';
export { ConfigError, isSecretRef, parseSecretRef } from './env.ts';
export { getConfig } from './store.ts';
export {
  awsClientDefaults,
  type ClientConfig,
  clientConfig,
  dynamoDoc,
  eventBridge,
  redis,
  s3,
  s3ClientConfig,
  sns,
  sqs,
} from './aws.ts';

/**
 * Spec §4.2, byte-for-byte: `initConfig(source?: NodeJS.ProcessEnv): Promise<Config>`.
 * The build-time secret-resolver injection stays internal to `store.ts`/`env.ts` — a public
 * escape hatch for substituting the JWT-secret resolver does not belong on the surface of
 * the package that owns secret loading.
 */
export function initConfig(source?: NodeJS.ProcessEnv): Promise<Config> {
  return initConfigWithOptions(source);
}

/**
 * Drops the memoized Config and disposes every memoized client, leaving the process
 * uninitialized. Also the shutdown path for a service.
 */
export async function disposeConfig(): Promise<void> {
  clearConfig();
  await disposeClients();
}

/**
 * §12.14. A stale memo makes a later override *silently not take*: section-04's
 * `useTestDynamoTable` re-points IDEMPOTENCY_TABLE per suite, section-06's reclaim suites
 * run OUTBOX_CLAIM_TIMEOUT_MS=100, and section-09's store-unavailable test points at a
 * nonexistent table. If a memoized DynamoDBDocumentClient survived, those suites would
 * target the wrong table and pass or fail meaninglessly.
 */
export async function resetConfig(env: NodeJS.ProcessEnv): Promise<Config> {
  await disposeConfig();
  return initConfigWithOptions(env);
}
