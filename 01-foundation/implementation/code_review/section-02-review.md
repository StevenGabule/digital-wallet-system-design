# Section 02 — code review (subagent)

Verified correct by the reviewer: base32 encoder (exactly 16 chars/10 bytes, all 32 symbols
reachable, unbiased), `isId` unfoolable, `Money.parse` cannot be bypassed by a branded
value, `allocate` never produces a negative part or pays a zero-weight party, `add`/`sub`/
`mulInt` safe because MONEY_MAX << 2^53, `toErrorBody` drops `details` on 5xx and never
touches `cause`, `Object.keys` excludes polluted prototype keys, `.sort()` really is UTF-16
code-unit order, the 12 REDACT_PATHS match §6.5 exactly, pino children inherit the mixin,
`startMetricsEmitter`'s clearInterval-then-emit ordering is right.

## HIGH
- **H1 `money.ts` percentOfBps — silent one-cent error.** `a * bps` can exceed 2^53 inside
  the legal domain; the float product rounds, and the /10000 brings the *rounded* value back
  into range, so no guard fires. `percentOfBps(950_000_000_001, 9999)` returned
  949_905_000_001 instead of 949_905_000_000. Violates the §12.15 rule the test block exists
  to protect; in a fee leg that is an unbalanced ledger entry.
- **H2 `canonical-json.ts` — unbounded recursion.** No cycle guard (self-referencing object
  → RangeError, which is not an AppError and escapes every `instanceof` handler) and no
  depth cap (a few thousand nested arrays fit under any body limit → stack overflow). This
  runs on attacker-controlled bodies in section 09.
- **H3 `money.ts` allocate — rejects legal input.** The `a * w` safe-integer guard throws for
  bps-shaped weights on large amounts: `allocate(MONEY_MAX, [9700, 300])` (a 97/3 fee split)
  threw, blaming the weights when the real constraint was the intermediate product.

## MEDIUM
- **M1** The five `AppError` subclasses could not carry a `cause`, contradicting the file's
  own contract comment and §12.13's premise that 5xx errors wrap Postgres causes.
- **M2** `createLogger` returned the narrow `Logger`, erasing `level`/`fatal`/`trace` that
  section 03 (configured level) and section 08 (FastifyBaseLogger) need.
- **M3** `resetMetrics()` orphaned already-handed-out handles: a module-scope
  `const lag = gauge('outbox_lag')` would silently write to a detached object after any
  later test's reset.
- **M4** `canonicalJson` used a denylist, so exotic objects were serialized as their own
  enumerable keys — `Uint8Array([1,2])` collided with `{0:1,1:2}`, class instances with the
  plain object of their fields. This digest is the idempotency replay key.
- **M5** §12.13 was enforced with `httpStatus >= 500`, which fails open for a malformed
  status.

## Tests weaker than the plan required
- T1 the 30 s period and `unref()` were never exercised (stop() was called immediately).
- T2/T3 money property tests capped total at 1e6 / weights at 1000 — orders of magnitude
  below where H1 and H3 live.
- T4 the `enterWithContext` test wrapped the call in `runWithContext`, which is *not* the
  §12.10 scenario section 08 will hit.
- T5 no canonical-json coverage for cycles, depth, null prototypes, class instances, typed
  arrays, boxed primitives, `toJSON` returning undefined, or nested key shuffling.
- T6 redaction asserted "does not match a regex" rather than equality with the censor.

## LOW
- L1 `sum` is order-dependent (every prefix sum is checked) — undocumented.
- L2 `TestClock.advance(NaN)` / `set(invalid Date)` permanently poisons the clock.
- L3 `BODY_RE` interpolated the alphabet into a character class.
- L4 `toJSON` was invoked without the property key that `JSON.stringify` passes.
- L5 the at-shutdown metrics line depends on pino's default destination being synchronous —
  verify before section 08 wires `stop()` ahead of `process.exit()`.
