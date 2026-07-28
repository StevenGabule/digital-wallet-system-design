# Stage A — inline code review

Run in the main context, no subagent. Reviewed `df19c26` (`Tx.isolation` + `@app/ledger`
scaffold). Five findings; four fixed in a follow-up commit, one documented.

---

## 1. MEDIUM — `instantiateAll()` was a hand-maintained list *(fixed)*

`errors.test.ts` built its coverage set by hand-writing all 21 constructors. Add a 22nd error
class and every assertion below it — including "no code is assigned twice" — silently stops
covering it while staying green.

**This is the same silent-pass shape split 01's final audit caught in the §6.6 grep test**,
where a single total-count guard was satisfiable by one scan root alone. Writing it again one
stage later says the lesson needs to be a habit, not a memory.

**Fix:** the list is derived from the module's own exports — anything whose `prototype
instanceof LedgerError` — with a `ARGS` map supplying constructor arguments only where
needed. A new error class is covered the moment it is exported.

**Plus the guard the derivation itself needs:** `discovers every exported error class`
asserts at least 21 are found and that a hand-listed sample all appear. Without it a broken
filter finds zero classes and every downstream assertion passes vacuously — green, covering
nothing. That is precisely the failure mode this finding is about, so the fix had to not
reintroduce it one level up.

## 2. MEDIUM — `CUSTOMER_FACING_KINDS` / `SINGLETON_KINDS` could drift from `AccountKind` *(fixed)*

The two arrays are meant to partition the union: customer-facing kinds are overdraft-guarded,
singletons are deliberately allowed to go negative. Nothing tied them to `AccountKind`, so
adding a seventh kind compiles cleanly and lands in neither list — and the TypeScript
counterpart to `chk_accounts_no_overdraft` then skips it. A new customer-facing kind could
overdraft.

**Fix:** two compile-time assertions, `_EveryKindIsListed` and `_NoKindIsInBothLists`.

**Sub-finding, and the reason this one is worth reading:** the first version of the guard did
not guard. It was written as

```ts
const _x: [Unpartitioned, Overlapping] = [undefined as never, undefined as never];
```

which always compiles, because `never` is assignable to every type — the assertion holds
whether or not the lists partition the union. Rewritten as `type AssertNever<T extends never>
= T`, which fails at the type argument instead.

**Verified empirically rather than by reasoning:** added a seventh kind `'escrow'`, ran
`tsc --noEmit`, and confirmed `error TS2344: Type '"escrow"' does not satisfy the constraint
'never'`, then restored and confirmed clean. A guard nobody has watched fail is not a guard.

## 3. LOW — `Tx.isolation` reports the requested level, not the server's *(documented)*

The field is derived from `opts`, so it says what the caller asked for. If
`default_transaction_isolation` were ever raised server-side or per-role, a bare `BEGIN`
would really be SERIALIZABLE while the field still said `read committed`.

**Not a defect, and deliberately not "fixed".** The unsafe direction is impossible: asking for
serializable always issues `BEGIN ISOLATION LEVEL SERIALIZABLE`, so `'serializable'` is never
a lie. The reverse merely makes `postEntries` refuse a transaction that would have been
acceptable — the right way to fail, because 02's guarantee is that the caller *declared* its
intent, not that the server happened to be configured favourably.

Recorded in the `Tx.isolation` docstring, including the note that `isolation.int.test.ts` will
fail loudly if the server default ever changes, and that such a failure is information rather
than a broken test.

## 4. LOW — `Tx` is built through `as unknown as Tx` *(accepted, no change)*

`makeTx` constructs an object literal and casts it, so adding a field to the `Tx` interface is
not checked against the construction. A typo — `isolaton` — would compile and yield
`undefined` at runtime.

Not worth restructuring: the cast exists to keep the brand symbol unexported, which is what
makes `enqueueEvent(pool, …)` a compile error. `isolation.int.test.ts` asserts the field
against `SHOW transaction_isolation`, so a typo fails a test rather than reaching production.
Noted so the next person to add a `Tx` field knows the compiler will not help them.

## 5. NIT — mixed import styles in `errors.test.ts` *(fixed)*

Imported `LedgerError` from `../src/errors.ts` while everything else came from `../src/index.ts`,
which quietly bypassed the public surface the test is supposed to be exercising. Both now come
from `index.ts`.

---

## Not changed, and why

- **`NotInSerializableTransactionError` is a 500, not a 4xx.** No client input causes it; it is
  a programming error in a caller that opened the transaction at the wrong isolation. Correct
  as written.
- **21 error classes against §4.8's list of 19.** `amount_out_of_range` and `forbidden_wallet`
  appear in §5's status table but are missing from §4.8's enumeration. The table is the
  operative spec for the edge, so both were added; recorded as a spec deviation rather than
  treated as scope creep.

## Gate

`npm run verify` green: 49 files, **462 tests** (Stage A's own coverage went 6 → 7 with the
derivation guard). The partition guard was watched failing and then watched passing.
