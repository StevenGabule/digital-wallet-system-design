# Split 14 — Definition-of-Done audit

Each §10 item, with the artifact that discharges it. D- and V-numbers refer to plan.md (V = a deviation
found while building). Test names are the Vitest `suite > name` form the coverage map uses.

1. **0025–0028 apply fresh and over 0024.** Fresh: every integration suite migrates a new schema to
   head. Over a live database: `upgrade.int.test.ts` migrates to 0024 and inserts a user's wallet.
   It then applies exactly 0025–0028 and asserts the following:
   - the re-created `chk_accounts_owner` is validated against the rows already there;
   - `acc_card_settlement_usd` is seeded;
   - nothing was lost;
   - the four card tables exist;
   - 0028's shape check replaced 13's pinned split range.

   02's chart-of-accounts guard (`ledger.schema.int.test.ts`, "seeds exactly the five USD internal
   singletons") names the new row. **Met** (D1; V7 added 0028).
2. **Cards issue and change state over HTTP; issuing is idempotent; caps hold under concurrency.**
   `issuing.int.test.ts` covers the following:
   - a virtual card is active at once;
   - a physical card activates only with its last4 (`last4_mismatch`);
   - freeze and unfreeze are idempotent by state, and a canceled card refuses both;
   - a canceled card frees its slot under the cap;
   - eight concurrent issuers get exactly five cards;
   - a replay with the same Idempotency-Key returns the first response byte for byte, issues nothing,
     and the same key with a different body is a 422;
   - a processor failure commits nothing and releases the key, so the retry issues;
   - another user's card is a 404 on every route;
   - the token never appears in any view;
   - the token cannot be computed from the public card id (`processor.test.ts`, V8).

   **Met.**
3. **§6.2's decision, with every §6.3 code tested, and stored answers on redelivery.**
   `authorization.int.test.ts` has one test per code. A scripted cross-check finds all eighteen codes
   in §6.3 referenced by the card tests; `authorization_not_open` lives in `lifecycle.int.test.ts`.
   - Approval places one hold, which moves `available` and not `balance`.
   - A redelivery returns the identical bytes and reserves nothing.
   - A re-ask under a new event id gets the first answer.
   - A redelivered decline stays the same decline after its cause has gone.
   - Precedence is covered at the edges in `rules.test.ts`.

   **Met** (V5: the daily sum counts what is still owed or taken).
4. **Increments, reversals, all five clearing shapes, refunds and expiry post exactly §6.5's legs.**
   `lifecycle.int.test.ts` covers each one:
   - an increment re-places ONE hold for the new total under the next saga id, and a declined one
     leaves the original hold intact;
   - partial and full reversal;
   - every clearing shape: exact, partial-and-final, over-capture, split shipment (non-final then
     final) and force capture;
   - duplicate clearing;
   - a clearing on a canceled card;
   - refunds to an active, a frozen and a closed wallet (suspense);
   - expiry by 14's sweeper, and by 02's sweeper first;
   - a late clearing after expiry becomes a linked force capture.

   **Met** (V4: re-reserving never fails an obligation).
5. **Concurrent authorizations cannot overdraw a wallet or pass a daily limit.** These run under
   `Promise.all`, in the "concurrency (§8 #1–#3)" suite:
   - N authorizations on one wallet approve exactly the affordable number;
   - N on one card past the daily limit are serialized by the card lock;
   - one event delivered concurrently produces one decision and one hold.

   **Met** (V1: `FOR NO KEY UPDATE`; V2: a burst may answer 503, and the tests redeliver as the
   processor does).
6. **A clearing always posts; a shortfall goes to suspense with an event; no wallet goes negative.**
   - Force capture and frozen-wallet clearings post, with suspense fronting the gap and
     `card.shortfall.recorded` emitted.
   - The property test's invariant 7 reads every balance each wallet ever held from 13's audit store
     and asserts none was below zero, with a vacuity guard.

   **Met.**
7. **The webhook verifies the signature over raw bytes, with its own secret.** The route keeps the raw
   buffer, and Fastify's 64 KiB `bodyLimit` refuses a larger body before it is read. Signature
   verification runs first on the bytes, before the PAN scan and before JSON parsing. After the
   parse, every value and key is scanned again (V8). The secret is required, with no default (V8).
   `webhook.int.test.ts`:
   - unsigned, tampered, wrong-secret and stale messages are 401 and touch nothing;
   - an oversized body is a 413;
   - a PAN anywhere in the body is a 422 and the body is never parsed or stored;
   - a PAN hidden behind a JSON escape (`\u0034…`) is a 422 too, and nothing is stored;
   - the same event id with a different body is a 422, and the first answer stands.

   **Met.**
8. **Read-only mode declines decisions and defers obligations.**
   - `authorization.int.test.ts` "system_read_only": a decision declines and reserves nothing.
   - `degraded.int.test.ts`: a clearing, a refund and a reversal of an open authorization each answer
     503 and keep nothing, then post on redelivery after recovery. A reversal with nothing to release,
     and a duplicate of a posted clearing, are still answered.

   **Met** (V3: reversals defer too, because releasing a hold writes legs 13's guard refuses).
9. **The property test holds every §9 invariant.** `invariants.property.int.test.ts` runs a seeded
   (`0x14_ca2d`) run of 300 mixed messages: decisions, increments, reversals, every clearing shape,
   refunds, expiry, wallet freezes and redeliveries, across two cards per wallet. Afterwards:
   - the ledger sums to zero;
   - every account equals its resum;
   - every open authorization has exactly one pending hold of `approved − captured`, and nothing else
     reserves;
   - `card_settlement` equals captures minus refunds;
   - one header per movement, carrying only its own legs;
   - no answer was left half-written;
   - no wallet ever went negative.

   It passed under four seeds during development. **Met.**
10. **No-PAN walk, import allow-list, route classes.**
    - `no-pan.int.test.ts` "no column in the live schema can hold a PAN" passes with the new tables.
      Six allow-list entries name their guard (`packages/rails/test/pan-allowlist.ts`).
    - The by-construction ledger-write import allow-list names `packages/cards`.
    - `panGuard()` is asserted on all five body-taking card routes.
    - `degradation.int.test.ts` "EVERY registered route in EVERY service surface is explicitly
      classified" mounts `cardRoutes`. It asserts `/v1/cards*` is `mutation_nonfinancial` and the
      webhook is `correction`, which always passes.

    **Met.**
11. **Card spend reaches 09 and notifications; F13 is claimed and discharged.**
    `read-side.int.test.ts` drives real outbox rows through 09's real enrichment, projection and
    recipients:
    - a purchase is one out-row for exactly the wallet's leg, named for the merchant;
    - with a shortfall, only the wallet's share shows;
    - a clearing a frozen wallet could not pay leaves no history row;
    - a refund is an in-row of type `refund`;
    - notifications carry ids and cents only in `data`.

    F13 is `owned` by `14-card-issuing` in `infra/coverage/requirements.yaml` with five named
    discharging tests. The coverage audit passes: 42 requirements, 0 gaps. **Met.**

## Cross-split changes

Composition roots and the spec's named seams (D2–D11):
- ID prefixes in 01;
- 02's singleton kinds and chart of accounts;
- the `card_authorization` risk action for 06's gate, declared in 02's ports;
- config;
- auth scopes;
- 09's transaction type, projection, index and notify lists;
- the notification kinds;
- 13's route class, `KNOWN_SPLITS` and test allow-lists;
- `services/api` wiring and the expiry tick.

Two more were found while building:
- **V6:** a test-only isolation fix in 13's and 10's audit tests, plus a by-construction guard.
- **V7:** migration 0028 widens 13's coverage CHECK.

The security review of the merged split (V8) changed two more in 04: `RAIL_WEBHOOK_SECRET` is now
required like 14's secret, and 04's PAN walker is exported as `findPanPath` and scans object keys too.

## Verification record

- **First full `npm run verify`: two failures, both now fixed.**
  - `ids.test.ts` pins the ID-prefix set, and the three new prefixes had not been added.
  - Three of 12's queue tests failed. The global audit store pinned the cause to 13's chain-collision
    test (V6):
    - its blockers were written at 55.080–55.100 with the chain trigger switched off globally;
    - 12's posting failed at 55.115 with "audit chain head advanced concurrently" after five attempts;
    - no committed row ever held the seq it was refused for, because the collision was the posting's
      own second append at chain_seq 0.

  After the fix:
  - the audit-store suite ran three times alongside 12's queue and concurrency suites with zero
    failures, zero leaked blockers and zero seq-0 rows;
  - the new by-construction guard flags both of the old tests and passes on the fixed ones.
- **Second full run:** 1331/1331 tests passed across 142 files. The coverage audit then crashed on
  13's pinned split CHECK (V7). After 0028 it passes: 42 requirements, 0 gaps.
- **Final `npm run verify`** (typecheck, lint, smoke, full suite, coverage audit) on the final tree:
  **exit 0, 143 files, 1333/1333 tests, coverage audit ok (42 requirements, 0 gaps).**
- **Security review of the merged split (V8).** A new test reproduced each of the three findings
  before its fix. The first full run afterwards failed one test outside this change's code path:
  05's cash-out F5 saga was still `reserved` after its fixed three ticks. It passed three runs out
  of three alone, and it had not failed in any earlier saved run. The re-run on the final tree:
  **exit 0, 145 files, 1347/1347 tests, coverage audit ok (42 requirements, 0 gaps).**
