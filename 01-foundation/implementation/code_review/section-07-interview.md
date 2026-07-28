# Section 07 — review triage + interview

## Asked the user

Nothing. Two findings were spec-pinned rather than defects (see Accepted), and the rest are
straightforward security fixes on a boundary where the conservative choice is obvious.

## A correction to my own claim

I reported mutation-checking "the header's `alg` is never read". The reviewer is right that
the RS256 test does **not** pin that invariant — swapping the header breaks the HMAC under
any implementation, so the test passes whether or not `alg` is read. The mutant I ran was
killed by the `alg: none` test, not the RS256 one. The invariant is unobservable from
outside and rests on the code comment; the tests pin the *outcomes* (`alg: none` rejected,
RS256-shaped header rejected), which is what actually matters.

## Verified before fixing

```
base64url signature, 43 chars
  mutate the final character -> decodes to the SAME 32 bytes : true
  append '='                 -> decodes to the SAME 32 bytes : true
§12.16 pins ^[a-z]{2,3}_[0-9a-z]{16}$ verbatim
```

## Mutation-checked (each fails against the unfixed code)

| Mutation | Result |
|---|---|
| drop the canonical-signature guard | 3 failed |
| allow whitespace in minted scopes | 2 failed |
| `=== null` instead of `== null` in the two gates | 2 failed |
| make a missing Authorization header 401 instead of continuing | 1 failed |

## Fixed

| Finding | Fix |
|---|---|
| Signature malleability | `SIGNATURE_RE = /^[A-Za-z0-9_-]{43}$/` checked **before** decoding, so a padded, mutated-final-character, standard-alphabet or whitespace-containing spelling is rejected outright. |
| Scope injection at mint | `signToken` rejects any scope that is empty or contains whitespace. |
| `ttlSec: NaN` | Rejected; also bounded at 24 h. |
| Gate crashes past on `undefined` | Both `requireScopes` and `requireAuth` use `== null`. |
| `requireScopes()` fails open | Throws at **construction**. A route wanting only authentication uses `requireAuth`. My test that asserted the fail-open was replaced. |
| `SCOPES` mutable | `Object.freeze`d; the tautological test replaced with a real one. |
| Bearer case-sensitivity | `/^Bearer +(?<token>\S+)$/i` — RFC 7235 makes the scheme case-insensitive. |
| Three `getConfig()` reads | Destructured once per call. |
| Constant failure message | Extracted as `AUTH_FAILURE_MESSAGE` and asserted identical across five failure paths, so no path can start differing. |

## Tests added

`plugin.test.ts` is new — the plugin had **zero** coverage. 74 tests in the package now
(was 47):

- The **no-header-continues rule**, explicitly. Mutation-checked.
- `decorateRequest('principal', null)`; fastify-plugin registration; non-Bearer and
  malformed-Bearer rejection; the three case variants; extra whitespace.
- `requireAuth`/`requireScopes` deny an `undefined` principal.
- A **positive control on `craft()`** — without it thirteen rejection tests could pass while
  actually failing at the signature step.
- A **correctly signed non-JSON payload**, which is the only way to reach the `JSON.parse`
  try/catch at all.
- Four non-canonical signature spellings.
- `__proto__` payload; trailing-newline `sub`; `signToken`→`verifyToken` scope fidelity.

## Accepted / deferred

- **`SUB_RE` is looser than `@app/core`'s id grammar** (it allows `i`,`l`,`o`,`u` and any
  2–3 char prefix, so `wal_…` is a valid subject). §12.16 pins the regex verbatim, so it
  stays. Documented in a code comment telling consumers that need the stricter check to call
  `isId('usr', …)` rather than assume the two agree.
- **`requireScopes` returns an async handler typed `preHandlerHookHandler`** (the callback
  form). The spec pins that return type. It works because Fastify duck-types the returned
  thenable; the hazard is a caller invoking it with a `done` callback. Section 08 is the only
  caller and passes it to `preHandler:` — noted as a hand-off.
- **`WWW-Authenticate: Bearer` on 401s** (RFC 7235 §3.1). Section 08 owns the error handler;
  recorded as a hand-off rather than bolted on here.
- **`fp` dependency on `request-context-plugin`.** The dependency name does not exist until
  section 08 creates the plugin; adding it now would break registration. Hand-off note.
