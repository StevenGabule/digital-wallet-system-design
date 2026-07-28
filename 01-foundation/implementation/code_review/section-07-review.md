# Section 07 — code review (subagent, adversarial)

Confirmed sound: the HMAC is genuinely over the *presented* `header.payload`;
`timingSafeEqual` sits behind an explicit length guard; claims are parsed only AFTER the
signature verifies (no pre-auth `JSON.parse` DoS); the public surface matches §4.4 as amended
(§12.8 `Principal | null`, §12.1 `Scope` not `string`, `Principal.scopes` left `string[]`);
the nine scopes are right; the `@ts-expect-error` fence is real; config is read lazily.

## Test integrity — two suites could pass vacuously
- **No positive control on `craft()`.** Thirteen crafted-rejection cases rested on the
  unverified assumption that `craft` reproduces the production signature. If it ever drifted
  they would all keep passing — while actually failing at the *signature* step, leaving the
  `iss`/`exp`/`sub` checks they are named for entirely unexercised.
- **The `JSON.parse` try/catch was dead code.** Every "malformed" case died at the signature
  length guard, so `JSON.parse` never actually threw. Deleting the try/catch was a surviving
  mutant, and a correctly-signed non-JSON payload would have escaped as a raw `SyntaxError`
  → 500 instead of the mandated 401.
- **My alg mutation-check claim was overstated.** The RS256 test passes under *any*
  implementation, because swapping the header always breaks the HMAC. The only mutant it
  kills is "trust alg and skip verification", already killed by the `alg: none` test. The
  "never reads alg" invariant is unobservable black-box and rests on the code comment.

## Signature malleability (base64url is non-canonical)
An HMAC-SHA256 signature is 43 base64url chars carrying 258 bits, so the final character's
low 2 bits are discarded: four spellings decode to the same 32 bytes. Node additionally
accepts `=` padding, the `+`/`/` alphabet, and embedded whitespace. **Verified**: mutating
the 43rd character and appending `=` both decode identically. Not a forgery, but one bearer
token gets many spellings — defeating anything that keys on the raw string (revocation list,
replay cache, per-token rate limit).

## `signToken` footguns
- **Scope injection.** `scopes: ['wallet:read admin']` mints a token that verifies as **two**
  scopes, because the claim is space-delimited and the issuer never validated it. Split 03
  will derive scopes from role data.
- `ttlSec: NaN` serializes `exp` as `null` and mints a token that *always* 401s, with no
  signal at issue time.

## Security-gate shape
- `principal === null` in both `requireScopes` and `requireAuth`. The value comes from a
  runtime decoration in another package; if `authPlugin` is not registered it is `undefined`,
  the guard is skipped, and `new Set(principal.scopes)` throws a `TypeError` → **500 instead
  of 401**. A gate whose misconfiguration failure mode is "crash past" is the wrong shape.
- `requireScopes()` with zero scopes **fails open** (`[].every(…)` is `true`), and my own
  test asserted that as correct, locking it in.
- `SCOPES` was runtime-mutable (`as const` is compile-time only), and the test that claimed
  to check it was a tautology (`Object.isFrozen(X) || typeof X === 'object'`).

## `authPlugin` had ZERO tests
Neither test file imported it. Unpinned: the **no-header-continues rule** (the single most
load-bearing decision in the file — get it wrong and `/healthz` 401s or every route becomes
public), `decorateRequest('principal', null)`, non-Bearer rejection, and Bearer
case-sensitivity (RFC 7235 makes the scheme case-**insensitive**; `startsWith('Bearer ')`
rejected a compliant `bearer` client).

## Smaller
- The message-leak test covered one path only.
- No `__proto__` payload test (safe today by accident, not by design).
- No trailing-newline `sub` test — the canonical anchor bug for this regex shape.
- `getConfig()` read three times per token, so a `resetConfig` between them could mix
  generations.
- `SUB_RE` is looser than `@app/core`'s Crockford grammar and accepts any 2–3 char prefix.
- `requireScopes` returns an async handler typed as the callback-form `preHandlerHookHandler`.
- No `WWW-Authenticate: Bearer` on 401s (RFC 7235 §3.1) — section-08 owns the error handler.
- `fp` declares no `dependencies: ['request-context-plugin']` for the §5.3 ordering.
