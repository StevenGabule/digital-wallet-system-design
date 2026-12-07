import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  disposeConfig,
  getConfig,
  initConfig,
  isSecretRef,
  parseSecretRef,
  resetConfig,
} from '../src/index.ts';
import { buildConfig, secretsManagerConfig } from '../src/env.ts';
import { initConfig as initConfigInternal } from '../src/store.ts';
import { readFileSync } from 'node:fs';

/** The smallest env that satisfies every required variable. */
const MINIMAL: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:55433/wallet',
  AUTH_JWT_SECRET: 'x'.repeat(32),
  QR_SIGNING_SECRET: 'x'.repeat(32),
  KYC_FINGERPRINT_KEY: 'x'.repeat(32),
  RAIL_WEBHOOK_SECRET: 'x'.repeat(32),
  CARD_ISSUING_WEBHOOK_SECRET: 'x'.repeat(32),
};

// Every test starts from an uninitialized process: initConfig is memoized, so a leftover
// Config from a previous test would make the boot-failure cases silently return it.
beforeEach(async () => {
  await disposeConfig();
});
afterEach(async () => {
  await disposeConfig();
});

describe('required variables fail at boot, naming the variable', () => {
  it('missing DATABASE_URL throws and names it', async () => {
    const { DATABASE_URL: _omit, ...env } = MINIMAL;
    await expect(initConfig(env)).rejects.toThrow(/DATABASE_URL/);
  });

  it('missing AUTH_JWT_SECRET throws and names it', async () => {
    const { AUTH_JWT_SECRET: _omit, ...env } = MINIMAL;
    await expect(initConfig(env)).rejects.toThrow(/AUTH_JWT_SECRET/);
  });

  it('an empty string counts as missing', async () => {
    await expect(initConfig({ ...MINIMAL, DATABASE_URL: '' })).rejects.toThrow(/DATABASE_URL/);
  });

  it('a non-numeric number variable throws and names it', async () => {
    await expect(initConfig({ ...MINIMAL, DB_POOL_MAX: 'lots' })).rejects.toThrow(/DB_POOL_MAX/);
  });

  it('a non-integer or non-positive number variable throws', async () => {
    await expect(initConfig({ ...MINIMAL, DB_POOL_MAX: '2.5' })).rejects.toThrow(/DB_POOL_MAX/);
    await expect(initConfig({ ...MINIMAL, PORT: '0' })).rejects.toThrow(/PORT/);
    await expect(initConfig({ ...MINIMAL, PORT: '70000' })).rejects.toThrow(/PORT/);
  });

  it('an out-of-union LOG_LEVEL throws and names it', async () => {
    await expect(initConfig({ ...MINIMAL, LOG_LEVEL: 'verbose' })).rejects.toThrow(/LOG_LEVEL/);
  });
});

describe('AUTH_JWT_SECRET length floor (§12.16)', () => {
  it('rejects a secret shorter than 32 characters', async () => {
    await expect(initConfig({ ...MINIMAL, AUTH_JWT_SECRET: 'x'.repeat(31) })).rejects.toThrow(
      /AUTH_JWT_SECRET/,
    );
  });

  it('accepts exactly 32 characters', async () => {
    const cfg = await resetConfig({ ...MINIMAL, AUTH_JWT_SECRET: 'y'.repeat(32) });
    expect(cfg.auth.jwtSecret).toHaveLength(32);
  });

  it('the value shipped in .env.example clears the floor', async () => {
    // Read from disk, not hardcoded: a short example value would break the clean-checkout
    // DoD run, and that is exactly what this must catch.
    const example = readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8');
    const line = example.split('\n').find((l) => l.startsWith('AUTH_JWT_SECRET='));
    expect(line).toBeDefined();
    const value = line?.slice('AUTH_JWT_SECRET='.length) ?? '';
    const cfg = await resetConfig({ ...MINIMAL, AUTH_JWT_SECRET: value });
    expect(cfg.auth.jwtSecret).toBe(value);
    expect(value.length).toBeGreaterThanOrEqual(32);
  });
});

// 14 plan V8: both webhook secrets are required — no default, same floor. A defaulted webhook
// secret is a constant from the source tree signing messages that move money.
describe.each([
  ['RAIL_WEBHOOK_SECRET', (c: Awaited<ReturnType<typeof resetConfig>>) => c.rails.webhookSecret],
  ['CARD_ISSUING_WEBHOOK_SECRET', (c: Awaited<ReturnType<typeof resetConfig>>) => c.cardIssuing.webhookSecret],
] as const)('%s is required, with the §12.16 floor', (name, field) => {
  it('missing throws and names it — there is no default to fall back to', async () => {
    const { [name]: _omit, ...env } = MINIMAL;
    await expect(initConfig(env)).rejects.toThrow(new RegExp(`${name} is required`));
  });

  it('shorter than 32 characters is refused', async () => {
    await expect(initConfig({ ...MINIMAL, [name]: 'x'.repeat(31) })).rejects.toThrow(new RegExp(name));
  });

  it('.env.example ships a value that clears the floor, and it lands in its own field', async () => {
    // A clean checkout's .env is a copy of .env.example (infra:up), so CI boots on this value.
    const example = readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8');
    const value = example.split('\n').find((l) => l.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';
    expect(value.length).toBeGreaterThanOrEqual(32);
    expect(field(await resetConfig({ ...MINIMAL, [name]: value }))).toBe(value);
  });
});

describe('getConfig lifecycle', () => {
  it('throws before initConfig', () => {
    expect(() => getConfig()).toThrow(/initConfig/);
  });

  it('returns the memoized instance and initConfig is idempotent', async () => {
    const a = await resetConfig(MINIMAL);
    const b = await initConfig({ ...MINIMAL, PORT: '9999' });
    expect(b).toBe(a);
    expect(getConfig()).toBe(a);
    expect(getConfig().http.port).toBe(3000); // the second call did NOT re-read
  });
});

describe('the §4.2 defaults table', () => {
  it('lands every documented default for a minimal env', async () => {
    const c = await resetConfig(MINIMAL);
    expect(c.databaseUrl).toBe(MINIMAL.DATABASE_URL);
    expect(c.db).toEqual({
      poolMax: 20,
      idleTimeoutMs: 10_000,
      statementTimeoutMs: 5_000,
      idleInTxTimeoutMs: 10_000,
      txMaxRetries: 5,
      txRetryBaseMs: 20,
      txRetryCapMs: 500,
    });
    expect(c.aws).toEqual({ region: 'us-east-1', endpointUrl: undefined });
    expect(c.idempotency).toEqual({ tableName: 'IdempotencyKeys' });
    expect(c.outbox).toEqual({
      busName: 'wallet-events',
      pollIntervalMs: 200,
      batchSize: 100,
      claimTimeoutMs: 30_000,
      maxAttempts: 10,
      retentionDays: 7,
    });
    expect(c.auth.issuer).toBe('wallet-local');
    expect(c.auth.clockSkewSec).toBe(30);
    expect(c.log.level).toBe('info');
    expect(c.log.service).toBeTypeOf('string');
    expect(c.log.service.length).toBeGreaterThan(0);
    expect(c.http).toEqual({ port: 3000, bodyLimitBytes: 1_048_576 });
    expect(c.redisUrl).toBe('redis://127.0.0.1:56380');
    expect(c.openSearchUrl).toBe('http://127.0.0.1:59201');
  });

  it('every value is overridable from the environment', async () => {
    const c = await resetConfig({
      ...MINIMAL,
      DB_POOL_MAX: '7',
      DB_STATEMENT_TIMEOUT_MS: '111',
      DB_IDLE_IN_TX_TIMEOUT_MS: '222',
      DB_TX_MAX_RETRIES: '3',
      DB_TX_RETRY_BASE_MS: '11',
      DB_TX_RETRY_CAP_MS: '99',
      AWS_REGION: 'eu-west-2',
      AWS_ENDPOINT_URL: 'http://127.0.0.1:54567',
      IDEMPOTENCY_TABLE: 'Other',
      EVENT_BUS_NAME: 'other-bus',
      OUTBOX_POLL_INTERVAL_MS: '5',
      OUTBOX_BATCH_SIZE: '6',
      OUTBOX_CLAIM_TIMEOUT_MS: '100',
      OUTBOX_MAX_ATTEMPTS: '2',
      OUTBOX_RETENTION_DAYS: '1',
      AUTH_ISSUER: 'wallet-test',
      LOG_LEVEL: 'debug',
      SERVICE_NAME: 'svc',
      PORT: '8080',
      REDIS_URL: 'redis://elsewhere:6379',
      OPENSEARCH_URL: 'http://elsewhere:9200',
    });
    expect(c.db.poolMax).toBe(7);
    expect(c.db.statementTimeoutMs).toBe(111);
    expect(c.db.idleInTxTimeoutMs).toBe(222);
    expect(c.db.txMaxRetries).toBe(3);
    expect(c.db.txRetryBaseMs).toBe(11);
    expect(c.db.txRetryCapMs).toBe(99);
    expect(c.aws).toEqual({ region: 'eu-west-2', endpointUrl: 'http://127.0.0.1:54567' });
    expect(c.idempotency.tableName).toBe('Other');
    expect(c.outbox).toEqual({
      busName: 'other-bus',
      pollIntervalMs: 5,
      batchSize: 6,
      claimTimeoutMs: 100,
      maxAttempts: 2,
      retentionDays: 1,
    });
    expect(c.auth.issuer).toBe('wallet-test');
    expect(c.log).toEqual({ level: 'debug', service: 'svc' });
    expect(c.http.port).toBe(8080);
    expect(c.redisUrl).toBe('redis://elsewhere:6379');
    expect(c.openSearchUrl).toBe('http://elsewhere:9200');
  });
});

describe('the Config is deeply frozen', () => {
  it('rejects mutation at every level', async () => {
    const c = await resetConfig(MINIMAL);
    expect(Object.isFrozen(c)).toBe(true);
    expect(Object.isFrozen(c.db)).toBe(true);
    expect(Object.isFrozen(c.aws)).toBe(true);
    expect(Object.isFrozen(c.outbox)).toBe(true);
    expect(Object.isFrozen(c.auth)).toBe(true);
    expect(Object.isFrozen(c.log)).toBe(true);
    expect(Object.isFrozen(c.http)).toBe(true);
    expect(Object.isFrozen(c.idempotency)).toBe(true);
    expect(() => {
      (c.db as { poolMax: number }).poolMax = 1;
    }).toThrow();
  });
});

describe('secretsmanager:// references', () => {
  it('detects and parses a reference', () => {
    expect(isSecretRef('secretsmanager://wallet/jwt')).toBe(true);
    expect(parseSecretRef('secretsmanager://wallet/jwt')).toBe('wallet/jwt');
  });

  it('treats a literal as a literal', async () => {
    expect(isSecretRef('x'.repeat(32))).toBe(false);
    expect(parseSecretRef('x'.repeat(32))).toBeUndefined();
    const c = await resetConfig({ ...MINIMAL, AUTH_JWT_SECRET: 'literal-'.repeat(5) });
    expect(c.auth.jwtSecret).toBe('literal-'.repeat(5));
  });

  it('rejects a reference with an empty secret name', () => {
    expect(isSecretRef('secretsmanager://')).toBe(false);
  });

  it('routes a reference through the resolver, passing the parsed secret NAME', async () => {
    const asked: string[] = [];
    const c = await buildConfig(
      { ...MINIMAL, AUTH_JWT_SECRET: 'secretsmanager://wallet/jwt' },
      {
        resolveSecret: async (name) => {
          asked.push(name);
          return 'z'.repeat(40);
        },
      },
    );
    expect(asked).toEqual(['wallet/jwt']);
    expect(c.auth.jwtSecret).toBe('z'.repeat(40));
  });

  it('applies the §12.16 floor to the RESOLVED value, not the reference string', async () => {
    // 'secretsmanager://wallet/short' is itself 29 chars — long enough to sneak past a
    // naive check on the raw value, and the resolved value is shorter still.
    await expect(
      buildConfig(
        { ...MINIMAL, AUTH_JWT_SECRET: 'secretsmanager://wallet/short' },
        { resolveSecret: async () => 'tiny' },
      ),
    ).rejects.toThrow(/AUTH_JWT_SECRET/);
  });

  it('does not resolve a literal at all', async () => {
    let called = false;
    await buildConfig(MINIMAL, {
      resolveSecret: async () => {
        called = true;
        return 'z'.repeat(40);
      },
    });
    expect(called).toBe(false);
  });
});

describe('the default resolver obeys the chicken-and-egg constraint', () => {
  // Secret resolution runs DURING initConfig, before the frozen Config exists. Building the
  // SecretsManagerClient via awsClientDefaults()/getConfig() would throw on every cloud
  // boot; secretsManagerConfig() takes the already-parsed values instead. These two
  // assertions are what would catch that regression — no network involved.
  it('takes the endpoint and static credentials when AWS_ENDPOINT_URL is set', () => {
    expect(secretsManagerConfig('us-east-1', 'http://127.0.0.1:54567')).toEqual({
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:54567',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    });
  });

  it('takes region only — no endpoint, no credentials — when it is unset', () => {
    expect(secretsManagerConfig('eu-west-2', undefined)).toEqual({ region: 'eu-west-2' });
  });

  it('never calls getConfig(): it resolves with the process uninitialized', async () => {
    await disposeConfig();
    expect(() => getConfig()).toThrow();
    const c = await buildConfig(
      { ...MINIMAL, AUTH_JWT_SECRET: 'secretsmanager://wallet/jwt' },
      { resolveSecret: async () => 'z'.repeat(40) },
    );
    expect(c.auth.jwtSecret).toBe('z'.repeat(40));
  });
});

describe('memoization survives concurrency and failure (§12.14)', () => {
  it('a resetConfig that overlaps an in-flight initConfig wins', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    // initConfig(OLD) parks inside secret resolution...
    const slow = initConfigInternal(
      { ...MINIMAL, IDEMPOTENCY_TABLE: 'OLD', AUTH_JWT_SECRET: 'secretsmanager://old' },
      {
        resolveSecret: async () => {
          await gate;
          return 'o'.repeat(40);
        },
      },
    );
    // ...while a reset installs NEW and completes.
    const fresh = await resetConfig({ ...MINIMAL, IDEMPOTENCY_TABLE: 'NEW' });
    expect(fresh.idempotency.tableName).toBe('NEW');
    // Now let the superseded build finish. It must NOT install itself.
    release?.();
    await slow;
    expect(getConfig().idempotency.tableName).toBe('NEW');
  });

  it('a failed init leaves the process re-initializable with a corrected env', async () => {
    const { DATABASE_URL: _omit, ...broken } = MINIMAL;
    await expect(initConfig(broken)).rejects.toThrow(/DATABASE_URL/);
    const c = await initConfig(MINIMAL);
    expect(c.databaseUrl).toBe(MINIMAL.DATABASE_URL);
  });

  it('concurrent initConfig calls install exactly one Config', async () => {
    const [a, b, c] = await Promise.all([
      initConfig(MINIMAL),
      initConfig({ ...MINIMAL, IDEMPOTENCY_TABLE: 'Other' }),
      initConfig(MINIMAL),
    ]);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(getConfig()).toBe(a);
  });
});
