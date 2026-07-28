import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { disposeConfig, getConfig, initConfig } from '../src/index.ts';

/**
 * The integration half of §12's `secretsmanager://` handling. The unit half (detection and
 * routing) is in `env.test.ts`.
 *
 * Compose's LocalStack `SERVICES` list deliberately excludes Secrets Manager, and
 * `compose.yaml` is owned by section 01 — so full emulation is out of scope. What is under
 * test is that the reference is *routed to the endpoint* rather than used verbatim as the
 * secret.
 *
 * (No longer §6.7-verbatim: section 10's audit corrected the LocalStack healthcheck, which
 * matched only `"available"` and so went permanently unhealthy after the first test run.
 * The `SERVICES` list this comment depends on is untouched.)
 */
const LITERAL = 'integration-literal-secret-0123456789';

function envWith(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...process.env, ...overrides };
}

beforeEach(async () => {
  await disposeConfig();
});

afterAll(async () => {
  await disposeConfig();
});

describe('secretsmanager:// resolution against the live stack', () => {
  it('a literal AUTH_JWT_SECRET passes through unchanged', async () => {
    const c = await initConfig(envWith({ AUTH_JWT_SECRET: LITERAL }));
    expect(c.auth.jwtSecret).toBe(LITERAL);
    expect(getConfig().auth.jwtSecret).toBe(LITERAL);
  });

  it('a reference is routed to the endpoint and NEVER used verbatim', async () => {
    const ref = 'secretsmanager://wallet/test-secret';
    // The reference string is itself 35 chars — comfortably past the §12.16 floor — so a
    // build that used it verbatim would succeed. It must not.
    expect(ref.length).toBeGreaterThanOrEqual(32);
    // Without this, the test would still go green on a machine with ambient AWS credentials:
    // the SDK would reach REAL Secrets Manager, answer ResourceNotFoundException, and the
    // assertions below would match — while proving the opposite of "routed via the endpoint".
    expect(
      process.env.AWS_ENDPOINT_URL,
      'AWS_ENDPOINT_URL must be set, or this test proves nothing',
    ).toBeDefined();

    let failure: unknown;
    try {
      await initConfig(envWith({ AUTH_JWT_SECRET: ref }));
    } catch (e) {
      failure = e;
    }

    expect(failure, 'initConfig must not succeed with an unresolvable reference').toBeDefined();
    // The error must come from the Secrets Manager CALL, not from parsing — that is what
    // proves the reference was routed to the endpoint rather than used verbatim. Whether
    // LocalStack answers service-not-enabled or ResourceNotFoundException depends on the
    // build; both are SecretsManager service exceptions.
    expect(String(failure)).toMatch(/secretsmanager|SecretsManager|ResourceNotFound/i);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).name).not.toBe('ConfigError');
    expect(() => getConfig()).toThrow();
  });

  it('the reference never becomes the configured secret, even on a retry', async () => {
    const ref = 'secretsmanager://wallet/test-secret';
    await initConfig(envWith({ AUTH_JWT_SECRET: ref })).catch(() => undefined);
    // The failed boot must leave the process uninitialized, not holding a half-built config.
    expect(() => getConfig()).toThrow();
    const c = await initConfig(envWith({ AUTH_JWT_SECRET: LITERAL }));
    expect(c.auth.jwtSecret).toBe(LITERAL);
  });
});
