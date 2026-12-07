import { ForbiddenError, UnauthenticatedError } from '@app/core';
import type { preHandlerHookHandler } from 'fastify';
import { AUTH_FAILURE_MESSAGE } from './jwt.ts';

/**
 * THE single place scopes are defined (§12.1/R12) — adding a scope is editing this object,
 * and split 13's coverage check reads it. A plain frozen const object, not an enum
 * (`erasableSyntaxOnly`). `as const` is compile-time only, hence the runtime freeze.
 */
export const SCOPES = Object.freeze({
  'wallet:read': 'balance, history, statements, cards',
  // Split 14 (plan D5): card issuing and card controls ride the wallet scopes.
  'wallet:write': 'transfers, top-ups, withdrawals, payments, requests, cards',
  'merchant:write': 'merchant onboarding, checkout, payouts',
  'support:read': 'read-only support views',
  'support:write': 'freezes, reversals, dispute actions',
  'risk:read': 'read-only risk views',
  'risk:write': 'risk decisions and overrides',
  'recon:read': 'read-only reconciliation views',
  'recon:write': 'reconciliation adjustments',
  // Split 03 (R12): distinct capabilities — reading a subject's KYC detail, voting on a
  // review, and suspend/reinstate/reopen are held by different people in a real program.
  'kyc:read': 'read KYC subject detail and history',
  'kyc:review': 'vote on manual KYC/sanctions reviews',
  'kyc:admin': 'suspend, reinstate, reopen KYC subjects',
  // Split 04 (R12): linking and reading funding sources; support's masked read.
  'funding_sources:read': 'list and fetch own funding sources',
  'funding_sources:write': 'link, verify and unlink funding sources',
  'support:funding_sources:read': 'read funding sources incl unlinked, masked',
  // Split 10 (§6.10): disputes, freezes, reversals, and the audit read, held separately.
  'support:dispute:read': 'read disputes, evidence, transitions, as-of ledger',
  'support:dispute:write': 'assign, transition, attach evidence, represent',
  'support:freeze:write': 'freeze and release accounts',
  'support:reversal:request': 'create reversal requests, list suspense',
  'support:reversal:approve': 'approve or reject reversal requests',
  'support:audit:read': 'read the immutable audit store',
} as const);

export type Scope = keyof typeof SCOPES;

/**
 * Variadic is AND: every listed scope must be present. The spec is silent on this; AND is
 * the recorded decision, because a route that needs two capabilities needs both.
 *
 * A null principal is 401, not 403 — unauthenticated is not forbidden.
 *
 * Zero scopes THROWS at construction. `scopes.every(...)` on an empty array is `true`, so a
 * data-driven `requireScopes(...computed)` that computed nothing would silently degrade to
 * "any authenticated principal" — a security gate that fails open. If a route genuinely
 * wants only authentication, it calls `requireAuth`.
 */
export function requireScopes(...scopes: Scope[]): preHandlerHookHandler {
  if (scopes.length === 0) {
    throw new Error('requireScopes() needs at least one scope; use requireAuth for auth-only');
  }
  return async function requireScopesHandler(request): Promise<void> {
    const principal = request.principal;
    // `== null`, not `=== null`: the value comes from a runtime decoration in another
    // package. If authPlugin is not registered it is `undefined`, and a `=== null` guard
    // would fall through to `principal.scopes` and crash past the gate with a 500 instead of
    // denying with a 401.
    if (principal == null) throw new UnauthenticatedError(AUTH_FAILURE_MESSAGE);

    const held = new Set(principal.scopes);
    if (!scopes.every((s) => held.has(s))) {
      // Names the requirement, never the principal's own scopes — an AppError message is
      // client-visible.
      throw new ForbiddenError(`this operation requires the scope(s): ${scopes.join(', ')}`);
    }
  };
}
