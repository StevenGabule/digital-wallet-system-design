import { disposeConfig, initConfig } from '@app/config';
import { ForbiddenError, newId, UnauthenticatedError } from '@app/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Principal, Scope } from '../src/index.ts';
import { requireAuth, requireScopes, SCOPES } from '../src/index.ts';

const ENV: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:55433/wallet',
  AUTH_JWT_SECRET: 'test-secret-that-is-at-least-32-chars',
  QR_SIGNING_SECRET: 'test-secret-that-is-at-least-32-chars',
  KYC_FINGERPRINT_KEY: 'test-secret-that-is-at-least-32-chars',
  RAIL_WEBHOOK_SECRET: 'test-secret-that-is-at-least-32-chars',
  CARD_ISSUING_WEBHOOK_SECRET: 'test-secret-that-is-at-least-32-chars',
};

const USER = newId('usr');

beforeEach(async () => {
  await disposeConfig();
  await initConfig(ENV);
});

afterAll(async () => {
  await disposeConfig();
});

/** The preHandler only ever touches `principal`. */
const fakeRequest = (principal: Principal | null): FastifyRequest =>
  ({ principal }) as unknown as FastifyRequest;
const fakeReply = {} as FastifyReply;

const invoke = async (handler: ReturnType<typeof requireScopes>, principal: Principal | null) =>
  (handler as (req: FastifyRequest, reply: FastifyReply) => Promise<void>)(
    fakeRequest(principal),
    fakeReply,
  );

describe('the SCOPES registry (§12.1/R12)', () => {
  const SEEDED = [
    'wallet:read',
    'wallet:write',
    'merchant:write',
    'support:read',
    'support:write',
    'risk:read',
    'risk:write',
    'recon:read',
    'recon:write',
    // Split 03 (R12): the registry is edited, and this pin is re-pinned, per decision.
    'kyc:read',
    'kyc:review',
    'kyc:admin',
    // Split 04 (R12).
    'funding_sources:read',
    'funding_sources:write',
    'support:funding_sources:read',
    // Split 10 (§6.10): re-pinned per decision.
    'support:dispute:read',
    'support:dispute:write',
    'support:freeze:write',
    'support:reversal:request',
    'support:reversal:approve',
    'support:audit:read',
  ];

  it('contains exactly the twenty-one seeded scopes', () => {
    expect(Object.keys(SCOPES)).toHaveLength(21);
    expect(Object.keys(SCOPES).sort()).toEqual([...SEEDED].sort());
  });

  it('gives every scope a human-readable description', () => {
    for (const [name, description] of Object.entries(SCOPES)) {
      expect(description, name).toBeTypeOf('string');
      expect(description.length, name).toBeGreaterThan(0);
    }
  });

  it('is frozen at runtime — `as const` is compile-time only', () => {
    // Split 13's coverage check reads this registry; a stray assignment must not rewrite it.
    expect(Object.isFrozen(SCOPES)).toBe(true);
    expect(() => {
      (SCOPES as unknown as Record<string, string>)['forged:scope'] = 'nope';
    }).toThrow();
    expect(Object.keys(SCOPES)).toHaveLength(21);
  });
});

describe('requireScopes', () => {
  it('passes a request carrying the scope', async () => {
    await expect(
      invoke(requireScopes('wallet:read'), { userId: USER, scopes: ['wallet:read'] }),
    ).resolves.toBeUndefined();
  });

  it('rejects a missing scope with 403 forbidden', async () => {
    const err = await invoke(requireScopes('wallet:write'), {
      userId: USER,
      scopes: ['wallet:read'],
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ForbiddenError);
    expect((err as ForbiddenError).httpStatus).toBe(403);
    expect((err as ForbiddenError).code).toBe('forbidden');
  });

  it('rejects a null principal with 401 — unauthenticated is not forbidden', async () => {
    const err = await invoke(requireScopes('wallet:read'), null).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UnauthenticatedError);
    expect((err as UnauthenticatedError).httpStatus).toBe(401);
  });

  it('is variadic AND: every listed scope must be present', async () => {
    // The spec is silent; AND is the recorded decision.
    const principal = { userId: USER, scopes: ['wallet:read', 'wallet:write'] };
    await expect(
      invoke(requireScopes('wallet:read', 'wallet:write'), principal),
    ).resolves.toBeUndefined();
    await expect(
      invoke(requireScopes('wallet:read', 'support:write'), principal),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('THROWS at construction when given no scopes — it must not fail open', async () => {
    // `[].every(...)` is true, so a data-driven requireScopes(...computed) that computed
    // nothing would silently degrade to "any authenticated principal".
    expect(() => requireScopes()).toThrow(/at least one scope/);
    // A route that genuinely wants only authentication uses requireAuth.
    await expect(
      invoke(requireScopes('wallet:read'), { userId: USER, scopes: ['wallet:read'] }),
    ).resolves.toBeUndefined();
  });

  it('denies an UNDEFINED principal, not just a null one', async () => {
    // An unregistered authPlugin leaves principal undefined; `=== null` would crash past
    // the gate with a 500 instead of denying with a 401.
    const err = await (
      requireScopes('wallet:read') as unknown as (r: FastifyRequest) => Promise<void>
    )({} as FastifyRequest).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UnauthenticatedError);
  });

  it('never leaks which scope was missing into the client-visible message', async () => {
    const err = await invoke(requireScopes('support:write'), {
      userId: USER,
      scopes: ['wallet:read'],
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    // The scope name is fine to expose, but the principal's own scopes are not.
    expect((err as Error).message).not.toContain('wallet:read');
  });
});

describe('requireAuth', () => {
  it('returns the principal and narrows the type', () => {
    const principal = { userId: USER, scopes: ['wallet:read'] };
    const got: Principal = requireAuth(fakeRequest(principal));
    // If requireAuth returned `Principal | null` this line would not typecheck.
    expect(got.userId).toBe(USER);
  });

  it('throws UnauthenticatedError on a null principal', () => {
    expect(() => requireAuth(fakeRequest(null))).toThrow(UnauthenticatedError);
  });
});

describe('the Scope union is a compile-time fence', () => {
  it('rejects an unregistered scope string', () => {
    // @ts-expect-error 'not:a:scope' is not a key of SCOPES
    const handler = requireScopes('not:a:scope');
    expect(handler).toBeTypeOf('function');

    // A registered one is fine.
    const ok: Scope = 'wallet:read';
    expect(SCOPES[ok]).toBeTypeOf('string');
  });
});
