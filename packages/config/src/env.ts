/**
 * THE ONLY FILE IN THE REPO PERMITTED TO TOUCH `process.env`.
 *
 * ESLint enforces that (§6.6 fence 1) and a source-tree grep test in section 10 backstops
 * it. Everything else in the system reads `getConfig()`.
 */
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import type { AwsCredentialIdentity } from '@aws-sdk/types';
import { AppError } from '@app/core';

export interface Config {
  readonly databaseUrl: string;
  readonly db: {
    readonly poolMax: number;
    readonly idleTimeoutMs: number;
    readonly statementTimeoutMs: number;
    readonly idleInTxTimeoutMs: number;
    readonly txMaxRetries: number;
    readonly txRetryBaseMs: number;
    readonly txRetryCapMs: number;
  };
  readonly aws: { readonly region: string; readonly endpointUrl: string | undefined };
  readonly idempotency: { readonly tableName: string };
  readonly outbox: {
    readonly busName: string;
    readonly pollIntervalMs: number;
    readonly batchSize: number;
    readonly claimTimeoutMs: number;
    readonly maxAttempts: number;
    readonly retentionDays: number;
  };
  readonly auth: {
    readonly jwtSecret: string;
    readonly issuer: string;
    readonly clockSkewSec: number;
  };
  readonly log: { readonly level: 'debug' | 'info' | 'warn' | 'error'; readonly service: string };
  readonly http: { readonly port: number; readonly bodyLimitBytes: number };
  /** Split 02 §6.8. Signs the P2P QR payload; `secretsmanager://` resolved like the JWT one. */
  readonly qr: { readonly signingSecret: string };
  /** Split 03 §6.6/§6.3. Provider/screener selection is config, never an isLocal branch. */
  readonly kyc: {
    readonly provider: 'log' | 'simulated' | 'vendor';
    readonly screener: 'log' | 'simulated' | 'vendor';
    readonly docsBucket: string;
    readonly kmsKeyAlias: string;
    /** HMAC key for deterministic CIP fingerprints — a stable key, never KMS-wrapped per row. */
    readonly fingerprintKey: string;
  };
  /** Split 04 §6.11. Behaviour selection, never environment detection. */
  readonly rails: {
    readonly bankRail: 'log' | 'simulated';
    readonly cardRail: 'log' | 'simulated';
    readonly clock: 'system' | 'test';
    readonly webhookBaseUrl: string | undefined;
    readonly webhookSecret: string;
    readonly settlementBucket: string;
    readonly odfiRouting: string;
    readonly odfiName: string;
    readonly companyId: string;
    readonly companyName: string;
  };
  /** Split 14 (plan D6). Processor selection is behaviour, never environment detection. The
   *  webhook secret is the card processor's OWN — a leaked ACH-partner secret must not be able
   *  to forge a card clearing, which moves money. */
  readonly cardIssuing: {
    readonly processor: 'log' | 'simulated';
    readonly webhookSecret: string;
    /** Split 16 (plan D15): days after a capture the network still accepts a chargeback. */
    readonly chargebackFilingDays: number;
    /** Split 16: the merchant's representment window, when the processor names none. */
    readonly representmentWindowDays: number;
  };
  readonly redisUrl: string; // declared here, client built by 12
  readonly openSearchUrl: string; // declared here, client built by 09
  readonly readSide: {
    /** v1 single-node: 1 shard, 0 replicas. Production sets both; never in the mapping literal. */
    readonly osShards: number;
    readonly osReplicas: number;
    readonly statementsBucket: string;
    /** Test isolation: parallel workers get their own queues/rules. '' in production. */
    readonly queueSuffix: string;
  };
  /** Split 10 §6.8/§6.6. Policy knobs, never behaviour switches. */
  readonly support: {
    readonly fourEyesThresholdCents: number;
    readonly chargebackDefaultResponseDays: number;
    readonly disputeFilingWindowDays: number;
    readonly evidenceBucket: string;
    readonly auditExportBucket: string;
  };
  /** Split 11 §6.2/§6.7. */
  readonly recon: {
    readonly fourEyesThresholdCents: number;
    readonly highSeverityCents: number;
    readonly breakSlaDays: number;
    readonly compositeWindowDays: number;
    /** Split 15 §6.4: days a posted card movement may wait for the network's report before
     *  the sweep opens a stale_pending break. */
    readonly cardSettleDays: number;
  };
  /** Split 12 §6. Policy knobs; HOT_BALANCE_TTL_MS is a correctness parameter (§6.7), not a
   *  performance one — it is the only bound on the crash-between-commit-and-invalidate window. */
  readonly hot: {
    readonly routeRefreshMs: number;
    readonly balanceTtlMs: number;
    readonly enqueueRecoveryMs: number;
    readonly writeRetentionDays: number;
    readonly promoteRetriesPerMin: number;
    readonly promoteSustainMin: number;
    readonly demoteWritesPerMin: number;
    readonly demoteSustainMin: number;
    readonly flapCooldownMin: number;
    readonly maxAccounts: number;
  };
  /** Split 13 §4/§6. */
  readonly ops: {
    readonly modeCacheMs: number;
    readonly sloFlushMs: number;
    readonly spanRetentionDays: number;
    readonly sloRetentionDays: number;
    readonly alarmRefireMinutes: number;
    /** Head sampling, 0–100 percent (1.0 ⇒ 100 in Compose and tests). */
    readonly traceSamplePct: number;
    readonly gitSha: string;
    readonly suspenseAlarmCents: number;
    readonly fraudFreezeSpike: number;
  };
}

function oneOf<T extends string>(
  env: NodeJS.ProcessEnv,
  key: string,
  values: readonly T[],
  fallback: T,
): T {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const found = values.find((v) => v === raw);
  if (found === undefined) {
    throw new ConfigError(`${key} must be one of ${values.join(', ')}, got "${raw}"`);
  }
  return found;
}

const KYC_IMPLS = ['log', 'simulated', 'vendor'] as const;

function kycImpl(env: NodeJS.ProcessEnv, key: string): Config['kyc']['provider'] {
  const raw = env[key];
  if (raw === undefined) return 'log';
  const found = KYC_IMPLS.find((v) => v === raw);
  if (found === undefined) {
    throw new ConfigError(`${key} must be one of ${KYC_IMPLS.join(', ')}, got "${raw}"`);
  }
  return found;
}

/**
 * Fixed defaults with no env var, per §4.2. Deliberately not knobs: an env var for the
 * idempotency TTL "invites re-litigating it", and the same reasoning applies here.
 */
const DB_IDLE_TIMEOUT_MS = 10_000;
const AUTH_CLOCK_SKEW_SEC = 30; // spec §4.4
const HTTP_BODY_LIMIT_BYTES = 1_048_576;

const MIN_JWT_SECRET_LENGTH = 32; // §12.16
const SECRET_REF_SCHEME = 'secretsmanager://';
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

/**
 * Part of the AppError family so the system has one error hierarchy. A boot failure never
 * reaches the wire, but §12.13 would give it the generic message if it somehow did.
 */
export class ConfigError extends AppError {
  constructor(message: string, cause?: unknown) {
    super({
      code: 'config_invalid',
      httpStatus: 500,
      message,
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export function isSecretRef(v: string): boolean {
  return parseSecretRef(v) !== undefined;
}

/** Returns the secret name, or undefined when the value is a literal. */
export function parseSecretRef(v: string): string | undefined {
  if (!v.startsWith(SECRET_REF_SCHEME)) return undefined;
  const name = v.slice(SECRET_REF_SCHEME.length);
  return name.length > 0 ? name : undefined;
}

export type SecretResolver = (name: string) => Promise<string>;

export interface BuildOptions {
  /** Injected by the unit tests only; not part of the package's public surface. */
  resolveSecret?: SecretResolver;
}

/**
 * An explicitly-empty variable is an error, never a silent fall-through to the default.
 * Section-04's `useTestDynamoTable` builds `IDEMPOTENCY_TABLE` from a per-worker suffix; if
 * that computation ever yields '', silently converging every worker on the shared table
 * would destroy the isolation the mechanism exists for, with no error to show for it.
 */
function str(env: NodeJS.ProcessEnv, key: string, fallback?: string): string {
  const raw = env[key];
  if (raw === undefined) {
    if (fallback !== undefined) return fallback;
    throw new ConfigError(`${key} is required but was not set`);
  }
  if (raw === '') throw new ConfigError(`${key} is set but empty`);
  return raw;
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number, min = 0, max = 2_147_483_647): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  if (raw === '') throw new ConfigError(`${key} is set but empty`);
  // Number() would accept '0x14', '1e3' and ' 20 '. An env var holding a count is decimal.
  if (!/^-?\d+$/.test(raw)) throw new ConfigError(`${key} must be a decimal integer, got "${raw}"`);
  const n = Number(raw);
  if (n < min || n > max) {
    throw new ConfigError(`${key} must be between ${min} and ${max}, got ${n}`);
  }
  return n;
}

function logLevel(env: NodeJS.ProcessEnv): Config['log']['level'] {
  const raw = env.LOG_LEVEL;
  if (raw === undefined) return 'info';
  const found = LOG_LEVELS.find((l) => l === raw);
  if (found === undefined) {
    throw new ConfigError(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got "${raw}"`);
  }
  return found;
}

/**
 * Chicken-and-egg: secret resolution runs *during* initConfig, before the frozen Config
 * exists, so this must be derived from the already-parsed values and must NOT call
 * getConfig() — that would throw on every cloud boot. Exported so the two branches are
 * directly assertable; it is the same shape as `awsClientDefaults()` by construction.
 */
export function secretsManagerConfig(
  region: string,
  endpoint: string | undefined,
): { region: string } & Partial<{ endpoint: string; credentials: AwsCredentialIdentity }> {
  return {
    region,
    ...(endpoint !== undefined
      ? { endpoint, credentials: { accessKeyId: 'test', secretAccessKey: 'test' } }
      : {}),
  };
}

async function resolveFromSecretsManager(
  name: string,
  region: string,
  endpoint: string | undefined,
): Promise<string> {
  const client = new SecretsManagerClient(secretsManagerConfig(region, endpoint));
  try {
    const out = await client.send(new GetSecretValueCommand({ SecretId: name }));
    if (out.SecretString === undefined) {
      throw new ConfigError(`secret "${name}" has no SecretString`);
    }
    return out.SecretString;
  } finally {
    client.destroy();
  }
}

/**
 * `AUTH_JWT_SECRET` and split 02's `QR_SIGNING_SECRET` may each hold either a
 * literal or a `secretsmanager://<name>` reference. The Compose stack has no Secrets
 * Manager, so local values are literals; naming the reference form now makes the future
 * compliance move a value change rather than a code change. A second `*_SECRET` variable
 * would reuse `resolveSecretValue` here; there is deliberately no generic suffix scan,
 * because nothing but `Config.auth.jwtSecret` would consume the result.
 */
async function resolveSecretValue(
  raw: string,
  region: string,
  endpoint: string | undefined,
  resolver: SecretResolver | undefined,
): Promise<string> {
  const ref = parseSecretRef(raw);
  if (ref === undefined) return raw;
  const resolve = resolver ?? ((n: string) => resolveFromSecretsManager(n, region, endpoint));
  return resolve(ref);
}

function deepFreeze<T>(o: T): T {
  for (const v of Object.values(o as Record<string, unknown>)) {
    // The isFrozen guard makes the helper safe on cyclic input, not just on the Config
    // literal it is called with today.
    if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) deepFreeze(v);
  }
  return Object.freeze(o);
}

export async function buildConfig(
  source: NodeJS.ProcessEnv,
  options: BuildOptions = {},
): Promise<Config> {
  const region = str(source, 'AWS_REGION', 'us-east-1');
  // The one variable whose absence is meaningful rather than an error: unset ⇒ real AWS.
  const endpointUrl = source.AWS_ENDPOINT_URL === '' ? undefined : source.AWS_ENDPOINT_URL;
  const rawSecret = str(source, 'AUTH_JWT_SECRET');

  // Every cheap synchronous check completes BEFORE the one potentially-networked step, so
  // a boot missing DATABASE_URL fails on DATABASE_URL rather than after a Secrets Manager
  // round trip.
  const draft = {
    databaseUrl: str(source, 'DATABASE_URL'),
    db: {
      poolMax: int(source, 'DB_POOL_MAX', 20, 1),
      idleTimeoutMs: DB_IDLE_TIMEOUT_MS,
      statementTimeoutMs: int(source, 'DB_STATEMENT_TIMEOUT_MS', 5_000),
      idleInTxTimeoutMs: int(source, 'DB_IDLE_IN_TX_TIMEOUT_MS', 10_000),
      // Minimum 1: a value of 0 would make withTransaction's loop body never execute —
      // the callback never runs, nothing commits, and the caller gets a 503. A silent no-op
      // transaction in a money system.
      txMaxRetries: int(source, 'DB_TX_MAX_RETRIES', 5, 1),
      txRetryBaseMs: int(source, 'DB_TX_RETRY_BASE_MS', 20),
      txRetryCapMs: int(source, 'DB_TX_RETRY_CAP_MS', 500),
    },
    aws: { region, endpointUrl },
    idempotency: { tableName: str(source, 'IDEMPOTENCY_TABLE', 'IdempotencyKeys') },
    outbox: {
      busName: str(source, 'EVENT_BUS_NAME', 'wallet-events'),
      pollIntervalMs: int(source, 'OUTBOX_POLL_INTERVAL_MS', 200),
      batchSize: int(source, 'OUTBOX_BATCH_SIZE', 100, 1),
      claimTimeoutMs: int(source, 'OUTBOX_CLAIM_TIMEOUT_MS', 30_000, 1),
      maxAttempts: int(source, 'OUTBOX_MAX_ATTEMPTS', 10, 1),
      retentionDays: int(source, 'OUTBOX_RETENTION_DAYS', 7, 1),
    },
    log: { level: logLevel(source), service: str(source, 'SERVICE_NAME', processName()) },
    http: {
      port: int(source, 'PORT', 3000, 1, 65_535),
      // Configurable, with the 1 MiB spec value as the default. It became configurable so
      // the bodyLimit test can use a limit small enough to be exceeded in a single socket
      // write: at 1 MiB the client is still streaming when Fastify rejects on Content-Length
      // and closes, and the response races an EPIPE on the client's remaining write. That is
      // correct server behaviour and a genuinely unobservable 413 — the fix belongs in the
      // knob, not in a tolerant assertion.
      bodyLimitBytes: int(source, 'HTTP_BODY_LIMIT_BYTES', HTTP_BODY_LIMIT_BYTES, 1),
    },
    redisUrl: str(source, 'REDIS_URL', 'redis://127.0.0.1:56380'),
    openSearchUrl: str(source, 'OPENSEARCH_URL', 'http://127.0.0.1:59201'),
    readSide: {
      osShards: int(source, 'OPENSEARCH_SHARDS', 1, 1),
      osReplicas: int(source, 'OPENSEARCH_REPLICAS', 0, 0),
      statementsBucket: str(source, 'STATEMENTS_BUCKET', 'wallet-statements'),
      queueSuffix: source.READ_SIDE_QUEUE_SUFFIX ?? '',
    },
    support: {
      fourEyesThresholdCents: int(source, 'SUPPORT_FOUR_EYES_THRESHOLD_CENTS', 50_000, 1),
      chargebackDefaultResponseDays: int(source, 'SUPPORT_CHARGEBACK_DEFAULT_RESPONSE_DAYS', 20, 1),
      disputeFilingWindowDays: int(source, 'SUPPORT_DISPUTE_FILING_WINDOW_DAYS', 60, 1),
      evidenceBucket: str(source, 'SUPPORT_EVIDENCE_BUCKET', 'wallet-dispute-evidence'),
      auditExportBucket: str(source, 'SUPPORT_AUDIT_EXPORT_BUCKET', 'wallet-support-audit-export'),
    },
    recon: {
      fourEyesThresholdCents: int(source, 'RECON_FOUR_EYES_THRESHOLD_CENTS', 50_000, 1),
      highSeverityCents: int(source, 'RECON_HIGH_SEVERITY_CENTS', 100_000, 1),
      breakSlaDays: int(source, 'RECON_BREAK_SLA_DAYS', 5, 1),
      compositeWindowDays: int(source, 'RECON_COMPOSITE_WINDOW_DAYS', 3, 1),
      cardSettleDays: int(source, 'RECON_CARD_SETTLE_DAYS', 3, 1),
    },
    hot: {
      routeRefreshMs: int(source, 'HOT_ROUTE_REFRESH_MS', 1_000, 1),
      balanceTtlMs: int(source, 'HOT_BALANCE_TTL_MS', 5_000, 1),
      enqueueRecoveryMs: int(source, 'HOT_ENQUEUE_RECOVERY_MS', 5_000, 1),
      writeRetentionDays: int(source, 'HOT_WRITE_RETENTION_DAYS', 7, 1),
      promoteRetriesPerMin: int(source, 'HOT_PROMOTE_RETRIES_PER_MIN', 20, 1),
      promoteSustainMin: int(source, 'HOT_PROMOTE_SUSTAIN_MIN', 2, 1),
      demoteWritesPerMin: int(source, 'HOT_DEMOTE_WRITES_PER_MIN', 2, 0),
      demoteSustainMin: int(source, 'HOT_DEMOTE_SUSTAIN_MIN', 30, 1),
      flapCooldownMin: int(source, 'HOT_FLAP_COOLDOWN_MIN', 60, 0),
      maxAccounts: int(source, 'HOT_MAX_ACCOUNTS', 64, 1),
    },
    ops: {
      modeCacheMs: int(source, 'MODE_CACHE_MS', 1_000, 1),
      sloFlushMs: int(source, 'SLO_FLUSH_MS', 10_000, 1),
      spanRetentionDays: int(source, 'OPS_SPAN_RETENTION_DAYS', 7, 1),
      // 90 — one quarter: an availability number computed over less than the reporting
      // window is not an availability number (§3.2).
      sloRetentionDays: int(source, 'OPS_SLO_RETENTION_DAYS', 90, 1),
      alarmRefireMinutes: int(source, 'ALARM_REFIRE_MINUTES', 60, 1),
      traceSamplePct: int(source, 'TRACE_SAMPLE_PCT', 100, 0, 100),
      gitSha: str(source, 'GIT_SHA', 'dev'),
      suspenseAlarmCents: int(source, 'SUSPENSE_ALARM_CENTS', 1_000_000, 1),
      fraudFreezeSpike: int(source, 'FRAUD_FREEZE_SPIKE', 10, 1),
    },
  };

  const jwtSecret = await resolveSecretValue(rawSecret, region, endpointUrl, options.resolveSecret);
  // §12.16: the floor applies to the RESOLVED value, not to the reference string.
  if (jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
    throw new ConfigError(
      `AUTH_JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters, got ${jwtSecret.length}`,
    );
  }

  // Split 02 §6.8. "Signing is not decoration: an unsigned QR is a text field the caller
  // fills in, and 'scan this code to pay @jane' becomes 'scan this code to pay whoever typed
  // the code'." Same floor as the JWT secret, and NO default — a QR secret that quietly
  // falls back to a constant is an unsigned QR wearing a signature.
  const qrSigningSecret = await resolveSecretValue(
    str(source, 'QR_SIGNING_SECRET'),
    region,
    endpointUrl,
    options.resolveSecret,
  );
  if (qrSigningSecret.length < MIN_JWT_SECRET_LENGTH) {
    throw new ConfigError(
      `QR_SIGNING_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters, got ${qrSigningSecret.length}`,
    );
  }

  // Split 03 §6.3. Deterministic fingerprints need a stable key; a defaulted HMAC key is a
  // non-key, so this is required with no fallback — same posture as QR_SIGNING_SECRET.
  const kycFingerprintKey = await resolveSecretValue(
    str(source, 'KYC_FINGERPRINT_KEY'),
    region,
    endpointUrl,
    options.resolveSecret,
  );
  if (kycFingerprintKey.length < MIN_JWT_SECRET_LENGTH) {
    throw new ConfigError(
      `KYC_FINGERPRINT_KEY must be at least ${MIN_JWT_SECRET_LENGTH} characters, got ${kycFingerprintKey.length}`,
    );
  }

  // Webhook secrets (04 §6.11, 14 §5): required, no default, same floor. A webhook secret that
  // falls back to a constant in the source tree is an unsigned webhook wearing a signature, and
  // both of these sign messages that move money — an ACH settlement or return, a card clearing
  // or refund. 04 and 14 shipped dev defaults here until 14's security review (14 plan V8).
  // Each keeps its own secret (14 plan D6). Production sets a secretsmanager reference.
  const railWebhookSecret = await resolveSecretValue(
    str(source, 'RAIL_WEBHOOK_SECRET'),
    region,
    endpointUrl,
    options.resolveSecret,
  );
  if (railWebhookSecret.length < MIN_JWT_SECRET_LENGTH) {
    throw new ConfigError(
      `RAIL_WEBHOOK_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters, got ${railWebhookSecret.length}`,
    );
  }
  const cardIssuingWebhookSecret = await resolveSecretValue(
    str(source, 'CARD_ISSUING_WEBHOOK_SECRET'),
    region,
    endpointUrl,
    options.resolveSecret,
  );
  if (cardIssuingWebhookSecret.length < MIN_JWT_SECRET_LENGTH) {
    throw new ConfigError(
      `CARD_ISSUING_WEBHOOK_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters, got ${cardIssuingWebhookSecret.length}`,
    );
  }

  // Split 16 (plan D15): a cardholder must be able to dispute for as long as 10 accepts the
  // dispute, or a dispute opened on day 60 could never be filed with the network.
  const chargebackFilingDays = int(source, 'CARD_CHARGEBACK_FILING_DAYS', 120, 1);
  if (draft.support.disputeFilingWindowDays > chargebackFilingDays) {
    throw new ConfigError(
      `SUPPORT_DISPUTE_FILING_WINDOW_DAYS (${draft.support.disputeFilingWindowDays}) must not exceed ` +
        `CARD_CHARGEBACK_FILING_DAYS (${chargebackFilingDays})`,
    );
  }

  return deepFreeze({
    ...draft,
    rails: {
      bankRail: oneOf(source, 'BANK_RAIL', ['log', 'simulated'] as const, 'log'),
      cardRail: oneOf(source, 'CARD_RAIL', ['log', 'simulated'] as const, 'log'),
      clock: oneOf(source, 'CLOCK', ['system', 'test'] as const, 'system'),
      webhookBaseUrl:
        source.RAIL_WEBHOOK_BASE_URL === '' ? undefined : source.RAIL_WEBHOOK_BASE_URL,
      webhookSecret: railWebhookSecret,
      settlementBucket: str(source, 'SETTLEMENT_BUCKET', 'wallet-settlement-files'),
      odfiRouting: str(source, 'ODFI_ROUTING', '021000021'),
      odfiName: str(source, 'ODFI_NAME', 'EXAMPLE ODFI BANK'),
      companyId: str(source, 'COMPANY_ID', '1234567890'),
      companyName: str(source, 'COMPANY_NAME', 'WALLET'),
    },
    cardIssuing: {
      processor: oneOf(source, 'CARD_ISSUING_PROCESSOR', ['log', 'simulated'] as const, 'log'),
      webhookSecret: cardIssuingWebhookSecret,
      chargebackFilingDays,
      representmentWindowDays: int(source, 'CARD_REPRESENTMENT_WINDOW_DAYS', 30, 1),
    },
    kyc: {
      provider: kycImpl(source, 'KYC_PROVIDER'),
      screener: kycImpl(source, 'KYC_SCREENER'),
      docsBucket: str(source, 'KYC_DOCS_BUCKET', 'wallet-kyc-documents'),
      kmsKeyAlias: str(source, 'KYC_KMS_KEY_ALIAS', 'alias/wallet-pii'),
      fingerprintKey: kycFingerprintKey,
    },
    qr: { signingSecret: qrSigningSecret },
    auth: {
      jwtSecret,
      issuer: str(source, 'AUTH_ISSUER', 'wallet-local'),
      clockSkewSec: AUTH_CLOCK_SKEW_SEC,
    },
  });
}

function processName(): string {
  const entry = process.argv[1];
  if (entry === undefined) return 'wallet';
  const base = entry.split('/').pop() ?? 'wallet';
  return base.replace(/\.[cm]?[jt]s$/, '') || 'wallet';
}

/** The single read of the real environment. Not re-exported from the package index. */
export function realEnv(): NodeJS.ProcessEnv {
  return process.env;
}
