# Section 02 — review triage + interview

## Asked the user

Nothing. Every finding was either a confirmed defect on a money/idempotency path (not a
judgement call) or a test gap. The one item that looked like a spec question — M1, whether
the `AppError` subclasses should inherit the arg-object constructor as the spec's empty
`{}` bodies literally show — is settled by section-09's own text: *"the fixed-code
subclasses like `ValidationError` carry the wrong codes"*, which only makes sense if the
subclasses fix their own code. Convenience constructors kept; `cause` added.

## Verified before fixing

H1 and H3 were reproduced numerically rather than taken on the reviewer's word:

```
950000000001 * 9999  float  -> 9499050000010000
                     exact  -> 9499050000009999   (odd, above 2**53)
old percentOfBps            -> 949905000001
correct (BigInt trunc)      -> 949905000000       # off by one cent, no throw
Number.isSafeInteger(1e12 * 9700) -> false        # H3: legal input, rejected
```

## Fixed

| # | Fix |
|---|---|
| H1 | `percentOfBps` computes `BigInt(a) * BigInt(bps) / 10_000n`. BigInt division already truncates toward zero, so §12.15 is preserved for negatives. Regression test pins the exact failing input plus a 500-case property test against exact BigInt truncation across the full legal range. |
| H2 | `serialize` carries a `Set` cycle guard (throws `ValidationError`, cleared in a `finally` so a repeated non-circular reference is still legal) and a `MAX_CANONICAL_DEPTH = 64` ceiling. Both throw `ValidationError`, so they stay inside the `AppError` envelope instead of surfacing as an unclassified RangeError. |
| H3 | `allocate` does the whole largest-remainder computation in BigInt; the `a * w` safe-integer rejection is gone. Tests now cover a 97/3 bps split of MONEY_MAX and a full-range property test. |
| M1 | All five subclasses take an optional trailing `cause`. |
| M2 | `createLogger` returns `pino.Logger`; `log` stays typed as the pinned narrow `Logger`. |
| M3 | Counter/gauge handles resolve their series by name on every call instead of closing over it, so `resetMetrics()` cannot detach a module-scope handle. Test added. |
| M4 | Allowlist instead of denylist: after `toJSON`, only arrays and objects whose prototype is `Object.prototype` or `null` are serialized; everything else throws. The explicit Map/Set branch is subsumed. |
| M5 | `toErrorBody` fails closed — the real message escapes only when `app.httpStatus < 500` is definitively true. |
| T1–T6 | Fake-timer test for the 30 s period and a `hasRef()` assertion for the unref; money property tests widened to the full legal range; a `enterWithContext` test with **no** enclosing `runWithContext` (the actual §12.10 shape) plus a sibling-scope non-contamination test; canonical-json tests for cycles, depth, null prototypes, class instances, typed arrays, boxed primitives, `toJSON`→undefined, `toJSON` key argument, and nested key shuffling; redaction now asserts equality with `[REDACTED]` and pins the exact 12-path list. |
| L1–L4 | `sum`'s order-dependence documented in a comment; `TestClock.advance/set` reject non-finite input; `BODY_RE` written literally; `toJSON` receives the property key exactly as `JSON.stringify` passes it. |

## Deferred

- **L5 — synchronous shutdown flush.** Whether pino's default destination flushes the final
  metrics line before `process.exit()` is section-08's problem (it owns the shutdown hook).
  Recorded in the section doc as a contract for 08 to verify, not papered over here.

## Let go

- The depth-2 redaction gap is a deliberate documented limitation with its own asserting
  test, per the plan. Not a finding.
