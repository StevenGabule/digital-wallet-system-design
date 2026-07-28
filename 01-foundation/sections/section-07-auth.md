I have everything needed. Generating the section content now.

# Section 07 — `@app/auth` (Plan Stage G)

## Overview

Build `@app/auth`: the identity primitives every later split imports. It contains:

- **`verifyToken` / `signToken`** — HS256 bearer JWT via `node:crypto` with a timing-safe compare. `signToken` is the **system's only token issuer** (manifest R8, recorded delta): no `POST /v1/sessions` ships in 01 — there is no credential store until split 03, and an endpoint minting tokens for whoever asks is auth theater. Split 03 decides the login flow on top of this primitive.
- **`SCOPES` registry + `Scope` union** (manifest R12) — the single place scopes are defined; adding a scope = editing this one registry; split 13's coverage check reads it.
- **`authPlugin`** — Fastify plugin decorating `request.principal`.
- **`requireAuth`** and **`requireScopes`** — the narrowing accessor and the scope-gate preHandler.

This section is **unit-test only** — no Compose stack, no database, no Dynamo. Registration of `authPlugin` into the server envelope happens in section-08 (`@app/http`'s `buildServer`); the "principal populated before `idempotent()` runs" ordering test lives in section-09 where both halves exist. Do not build either here.

**Dependencies:** section-01 (package skeleton at `packages/auth/`, workspace wiring, ESLint/vitest config) and section-03 (`@app/config`: `getConfig().auth` — `jwtSecret`, `issuer`, `clockSkewSec`; `initConfig(source?)` / `resetConfig` for tests). Also uses `@app/core`'s `UnauthenticatedError` (401 `unauthenticated`) and `ForbiddenError` (403 `forbidden`) from section-02.

**Blocks:** section-08 (http registers `authPlugin`), section-09 (idempotency namespaces its `pk` by `principal.userId`). May run in parallel with sections 04, 05, 06.

**Normative sources:** spec §4.4, amended by §12.1 (R8, R12), §12.8 (decoration typing), §12.16 (`sub` grammar). §12 outranks §4.4 where they conflict. Spec signatures are **byte-for-byte** — twelve later splits were specced against them.

---

## Tests first (write these, watch them fail, then implement)

Both files are pure unit tests. Obtain config via `initConfig`/`resetConfig` with an injected env source (`initConfig(source?: NodeJS.ProcessEnv)`) — never `process.env` directly (ESLint-banned outside `packages/config/src/env.ts`; test files carry an override but stay disciplined). Use a ≥ 32-char test secret — config rejects shorter (§12.16, enforced in section-03).

### `packages/auth/test/jwt.test.ts`

- **Test: valid token → `Principal`.** `signToken({ userId, scopes })` then `verifyToken` round-trips: `sub` → `userId`, space-delimited `scope` claim → `scopes` array. Use a `userId` matching the grammar (e.g. one produced by `@app/core`'s `newId('usr')` — 2–3 char lowercase prefix + 16 lowercase Crockford base32 chars fits `^[a-z]{2,3}_[0-9a-z]{16}$`).
- **Test: expired token → 401.** `signToken(p, { ttlSec: -120 })` (must be further in the past than the 30 s skew) → `verifyToken` throws `UnauthenticatedError`.
- **Test: wrong issuer → 401.** Hand-craft a token whose `iss` differs from `getConfig().auth.issuer` (sign it correctly otherwise).
- **Test: tampered payload → 401.** Take a valid token, mutate one payload byte (re-encode a modified claims object), keep the original signature.
- **Test: `alg: none` → 401.** Hand-craft header `{"alg":"none"}` with an empty signature segment. Passes structurally, fails the HMAC compare.
- **Test: RS256-shaped header over an HMAC body → 401.** Take a valid token, replace the header with `{"alg":"RS256","typ":"JWT"}`, keep the old signature. Because `verifyToken` never reads `alg` and always recomputes HMAC over the *presented* `header.payload`, the altered header invalidates the signature by construction — this is the alg-confusion closure the design claims.
- **Test: bad `sub` cases → 401 (§12.16).** Sign otherwise-valid tokens whose `sub` fails `^[a-z]{2,3}_[0-9a-z]{16}$`: uppercase prefix, too-short body, a `#` in the sub (the case that would collide the idempotency `pk` namespace `"{userId}#{key}"`), a ≥ 4-char prefix. Each → `UnauthenticatedError`. (Craft these by encoding the payload directly — `signToken` takes whatever `userId` it's given, so it can also be the crafting tool.)
- Malformed inputs (not three dot-separated segments, non-base64url garbage, non-JSON payload) → 401, never an uncaught `SyntaxError`.

Assert failures as `UnauthenticatedError` with `httpStatus === 401` (the HTTP mapping to a wire 401 goes through section-08's error handler; here the class is the contract).

### `packages/auth/test/scopes.test.ts`

- **Test: registry completeness.** `SCOPES` contains exactly the **nine seeded scopes** (list below); `Object.keys(SCOPES).length === 9`.
- **Test: `requireScopes` rejects a missing scope with 403.** Invoke the returned preHandler with a minimal fake request carrying `principal: { userId, scopes: ['wallet:read'] }` and assert `requireScopes('wallet:write')` rejects with `ForbiddenError` (`httpStatus === 403`). A request with the scope passes. A request with `principal: null` fails with `UnauthenticatedError` (401 — unauthenticated is not forbidden).
- **Test: `requireAuth` narrows.** Fake request with `principal: null` → throws `UnauthenticatedError`; with a principal → returns it (and TypeScript sees `Principal`, not `Principal | null`).
- **Compile fixture: `Scope` rejects unregistered strings.** `// @ts-expect-error` above `requireScopes('not:a:scope')` in this test file — `tsc --noEmit` (part of `verify`) enforces it. (Same technique as Stage F's `tx-nominal` fixture; a standalone fixture file under `tsc --noEmit` is an acceptable alternative if the repo adopted that pattern in section-06.)

---

## Public surface (byte-for-byte, §4.4 as amended)

`packages/auth/src/index.ts` exports exactly:

```ts
export interface Principal { userId: string; scopes: string[] }

export function verifyToken(token: string): Principal;                       // throws UnauthenticatedError
export function signToken(p: Principal, opts?: { ttlSec?: number }): string; // tests, and 03 until it owns issuance
export const authPlugin: FastifyPluginAsync;               // decorates request.principal
export function requireAuth(req: FastifyRequest): Principal;
export function requireScopes(...scopes: Scope[]): preHandlerHookHandler;    // §12.1 supersedes string[]

export const SCOPES: Record<…>;                            // const object, nine keys (see below)
export type Scope = keyof typeof SCOPES;

declare module 'fastify' { interface FastifyRequest { principal: Principal | null } }
```

Two §12 supersessions over §4.4's inline text, both binding:

- **§12.8:** the module augmentation is `principal: Principal | null` (not `principal?: Principal`). Decorated `null` per Fastify v5; `requireAuth` narrows.
- **§12.1/R12:** `requireScopes` takes `Scope`, not `string`.

`Principal.scopes` stays `string[]` — do not "improve" it to `Scope[]`; the signature is byte-for-byte and tokens may legitimately carry scopes minted by later registry versions.

## Implementation details

### Files

```
packages/auth/
  package.json          # exists from scaffold; add deps: @app/core, @app/config,
                        # fastify (^5.10.0), fastify-plugin (^5); "type": "module",
                        # "exports": { ".": "./src/index.ts" }
  src/
    index.ts            # re-export the public surface + module augmentation
    jwt.ts              # verifyToken, signToken, SUB_RE
    scopes.ts           # SCOPES, Scope, requireScopes
    plugin.ts           # authPlugin, requireAuth
  test/
    jwt.test.ts
    scopes.test.ts
```

(Internal file split is free; the export surface is not.)

### JWT (`src/jwt.ts`)

HS256 only, `node:crypto`, no JWT library. Mechanics:

- **`verifyToken(token)`**:
  1. Split on `.` into exactly three segments; anything else → `UnauthenticatedError`.
  2. Compute `createHmac('sha256', getConfig().auth.jwtSecret)` over `` `${header}.${payload}` `` and compare against the base64url-decoded third segment with `crypto.timingSafeEqual` (guard the length first — `timingSafeEqual` throws on length mismatch; unequal length is itself a 401). **The header's `alg` is never read** — the HMAC is always recomputed, which closes `alg: none` and RS256 confusion by construction.
  3. Parse the payload (base64url → JSON; parse failure → 401). Verify `iss === getConfig().auth.issuer` and `exp` with `getConfig().auth.clockSkewSec` (30 s) tolerance: valid iff `exp + skew > now` in seconds. Only `exp` and `iss` are verified per spec — no `nbf`/`iat` checks.
  4. Validate `sub` against `^[a-z]{2,3}_[0-9a-z]{16}$` (§12.16) — reject before it can ever reach an idempotency `pk`.
  5. Return `{ userId: sub, scopes: scope ? scope.split(' ') : [] }` (`scope` is the space-delimited claim).
  
  Every failure path throws `UnauthenticatedError` (401 `unauthenticated`) with a generic message — never echo token contents or the specific failure into the client-visible message (an `AppError` message is client-visible by definition).
- **`signToken(p, opts?)`**: header `{"alg":"HS256","typ":"JWT"}` (written, never read back), payload `{ sub: p.userId, scope: p.scopes.join(' '), iss: <config issuer>, iat, exp: iat + (opts?.ttlSec ?? default) }`, base64url segments, HMAC signature with the config secret. Default TTL is unpinned by spec — pick something short and sane (e.g. 3600 s) and note it. `Buffer.toString('base64url')` handles the encoding natively.

Config knobs consumed (all from section-03, sourced from `AUTH_JWT_SECRET` / `AUTH_ISSUER`, issuer default `wallet-local`): `getConfig().auth.jwtSecret`, `.issuer`, `.clockSkewSec`. The ≥ 32-char secret floor is config's job, not auth's. Read config lazily inside functions (per call), not at module load — `resetConfig` in tests must take effect.

*Simplification, recorded:* symmetric key, no JWKS. Upgrade trigger — the first real identity provider; `verifyToken` then swaps to `jose` behind the same signature.

### Scope registry (`src/scopes.ts`)

`SCOPES` is a **plain const object** (`erasableSyntaxOnly` forbids enums), keys are the scope names, values are short human-readable descriptions. The **nine seeded scopes** — §4.4's five plus 06/10's known additions from §12.1:

`wallet:read` (balance, history, statements) · `wallet:write` (transfers, top-ups, withdrawals, payments, requests) · `merchant:write` (merchant onboarding, checkout, payouts) · `support:read` · `support:write` (freezes, reversals, dispute actions) · `risk:read` · `risk:write` · `recon:read` · `recon:write`

`type Scope = keyof typeof SCOPES`. `requireScopes(...scopes: Scope[])` returns a `preHandlerHookHandler` that: throws `UnauthenticatedError` if `request.principal` is `null`, then checks **every** listed scope is present in `principal.scopes` (variadic = AND; spec is silent, this is the decision — record it in a doc comment); any missing → `ForbiddenError` (403 `forbidden`).

### Plugin (`src/plugin.ts`)

- `authPlugin` is a `FastifyPluginAsync` wrapped in **`fastify-plugin` (v5)** so the decoration escapes encapsulation when section-08 registers it.
- `fastify.decorateRequest('principal', null)` — Fastify v5 forbids reference-type defaults on `decorateRequest`; decorate `null`, assign per-request (§12.8, and the platform note in the pins).
- Hook behavior (`onRequest` or `preHandler` — pick one and be consistent with §5.3's chain, which places `authPlugin` after `requestContextPlugin`): if no `Authorization` header, **leave `principal` as `null` and continue** — public routes exist (`/healthz`); rejection is `requireAuth`/`requireScopes`' job at the route. If a header is present, it must be `Bearer <token>` and `verifyToken` must succeed, else throw `UnauthenticatedError` (section-08's §5.1 error handler turns it into the wire 401).
- `requireAuth(req)`: returns `req.principal` when non-null, else throws `UnauthenticatedError`. Its return type narrows — callers get `Principal`.

The preHandler-order contract this plugin slots into (§5.3, for context only — enforced and tested in sections 08/09): `requestContextPlugin → authPlugin → requireScopes(…) → idempotent() → handler`.

### Cross-cutting rules in force

- No build step: Node ≥ 24.12 runs `.ts` natively; relative imports carry the `.ts` extension; `import type` for types-only imports (`verbatimModuleSyntax`) — `FastifyRequest`, `FastifyPluginAsync`, `preHandlerHookHandler` are all type-only imports.
- `exactOptionalPropertyTypes` is on: with `opts?: { ttlSec?: number }`, use conditional spread rather than passing explicit `undefined`.
- No `process.env` anywhere in `packages/auth/src/**` (ESLint-enforced; config is the single reader).
- `strict`, `noUncheckedIndexedAccess` apply — indexing `parts[0]`/`parts[1]`/`parts[2]` after the split yields `string | undefined`; guard it (that guard *is* the malformed-token 401).

## Out of scope for this section (reference only)

- `authHeader(p?)` test-support helper and `buildServer` registration of `authPlugin` — section-08.
- `plugin.test.ts` integration cases over the real server (no token → wire 401, missing scope → wire 403) and the "principal populated before `idempotent()`" ordering test (`prehandler-order.test.ts`) — sections 08/09, where the server envelope and idempotency middleware exist.
- Any credential store, sessions endpoint, or login flow — split 03.

## AS BUILT (post-implementation)

`npm run verify` green: **394 tests** repo-wide, 74 in this package. Unit only — no stack.

```
packages/auth/src/{jwt,scopes,plugin,index}.ts
packages/auth/test/{jwt,scopes,plugin}.test.ts     48 + 13 + 13
```

### Security fixes found by review

Detail in `01-foundation/implementation/code_review/section-07-{review,interview}.md`.

1. **Signature malleability.** base64url is not canonical: an HMAC-SHA256 signature is 43
   characters carrying 258 bits, so the final character's low 2 bits are discarded — four
   spellings decode to the same 32 bytes — and Node also accepts `=` padding, the `+`/`/`
   alphabet, and embedded whitespace. Verified directly. Not a forgery, but one bearer token
   would have many spellings, defeating anything keyed on the raw string (revocation list,
   replay cache, per-token rate limit). Now a strict `^[A-Za-z0-9_-]{43}$` check *before*
   decoding.
2. **Scope injection at the mint.** `signToken({ scopes: ['wallet:read admin'] })` produced a
   token that verified as **two** scopes — the claim is space-delimited and the issuer never
   validated it. Split 03 will derive scopes from role data, so this had to close at the
   mint. `signToken` now rejects empty or whitespace-containing scopes, and a `NaN` `ttlSec`
   (which serialized `exp` as `null` and minted a token that always 401s).
3. **Both gates crashed past on `undefined`.** `principal === null` is wrong when the value
   comes from a runtime decoration in another package: an unregistered `authPlugin` leaves it
   `undefined`, the guard is skipped, and `new Set(principal.scopes)` throws — a **500 instead
   of a 401**. A gate whose misconfiguration failure mode is "crash past" rather than "deny"
   is the wrong shape. Now `== null`.
4. **`requireScopes()` with zero scopes failed open** (`[].every(…)` is `true`), and my own
   test asserted that as correct. It now throws at construction; a route wanting only
   authentication uses `requireAuth`.
5. `SCOPES` was runtime-mutable (`as const` is compile-time only) — now frozen. Bearer parsing
   was case-sensitive, which 401s an RFC-7235-compliant `bearer` client.

### Two suites that could have passed vacuously

- **No positive control on `craft()`.** Thirteen crafted-rejection tests assumed `craft`
  reproduced the production signature. Had it drifted, all thirteen would still pass — while
  failing at the *signature* step, leaving the `iss`/`exp`/`sub` checks they are named for
  unexercised. One assertion fixes it.
- **The `JSON.parse` try/catch was unreachable.** Every "malformed" case died at the signature
  length guard first, so `JSON.parse` never threw and deleting the handler was a surviving
  mutant — a correctly-signed non-JSON payload would have escaped as a raw `SyntaxError`
  (500) instead of the mandated 401. Now covered by a properly-signed garbage payload.

### Correction to an earlier claim of mine

I reported mutation-checking "the header's `alg` is never read". That is not what the RS256
test proves — swapping the header breaks the HMAC under *any* implementation, so the test
passes either way. The mutant I ran was killed by the `alg: none` test. The invariant is
unobservable from outside; what the tests pin is the outcome, which is what matters.

Four defences are mutation-checked: the canonical-signature guard, mint-time scope
validation, the `== null` gates, and the no-header-continues rule.

### Accepted / deferred

| Item | Reason |
|---|---|
| `SUB_RE` is looser than `@app/core`'s Crockford grammar and accepts any 2–3 char prefix, so `wal_…` is a valid subject. | §12.16 pins the regex verbatim. Documented in-code: a consumer needing the stricter check calls `isId('usr', …)` rather than assuming the two agree. |
| `requireScopes` returns an async handler typed as the callback-form `preHandlerHookHandler`. | The spec pins the return type. Fastify duck-types the thenable; the hazard is a caller passing `done`. Section 08 is the only caller and uses `preHandler:`. |
| No `WWW-Authenticate: Bearer` on 401s (RFC 7235 §3.1). | Section 08 owns the error handler — hand-off. |
| `fp` declares no `dependencies: ['request-context-plugin']`. | That plugin does not exist until section 08; declaring it now would break registration — hand-off. |

### Hand-offs to section 08

- Register `authPlugin` **after** `requestContextPlugin` (§5.3), and add the `fp` dependency
  declaration once the latter has a name.
- Emit `WWW-Authenticate: Bearer` on 401 responses.
- Call `requireScopes(...)` only as a `preHandler:` value, never with a `done` callback.

## Gate (definition of done for this section)

`jwt.test.ts` green (including the bad-`sub` cases), `scopes.test.ts` green (including the `@ts-expect-error` compile fixture under `tsc --noEmit`). Full `npm run verify` (typecheck && lint && test, sequential) green. One commit, stage letter **G** in the message.