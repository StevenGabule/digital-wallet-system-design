# Interview — Split 01 Foundation

2026-07-27. Two rounds were prepared; one sufficed — `spec.md` is unusually complete, and the
spec's own §11 open questions were already settled elsewhere (token issuance: change to 01 is
nil either way; the read-only degradation switch: 13's spec resolved it as a Fastify plugin +
DB trigger, no `withTransaction` signature change).

## Q1 — Research contradicts spec.md on three facts. How should they land?

Facts: (a) LocalStack `:3` silently breaks M3's claim mechanism —
`ReturnValuesOnConditionCheckFailure: 'ALL_OLD'` needs ≥ 4.0, so pin `4.14` (last token-free
tag); (b) Node type stripping is flag-free since 22.18 and stable in 24.12, so the "≥ 22.6 +
`--experimental-strip-types`" pin is outdated; (c) the PutEvents partial-failure test cannot
run against LocalStack (no per-entry failures emulated) and must be a unit test.

**Answer: Update spec.md + commit.** The spec is the binding artifact; committed docs should
be true, and downstream splits copy its Compose file.

## Q2 — Three cross-split asks arrived after 01's spec froze. Fold in now or defer?

Asks: split 12 needs `'hw'` in the `IdPrefix` union and §5.2's replay wording widened for
`202`s; split 13 wants correlation-context `SET LOCAL` statements inside `withTransaction`
so audit triggers can read who/what from the session.

**Answer: Fold in now.** All three are additive and cheap (one union member, one sentence,
one `set_config` round trip after `BEGIN`). 12 and 13 never patch 01's packages, and
`withTransaction`'s behavior is final before 02 builds on it.

## Applied

All five spec edits landed in `spec.md` §4.1, §5.2, §6.1, §6.7, §9, §10 and were committed.
`kms` was also added to the LocalStack `SERVICES` list per manifest §9.4 (03's envelope
encryption) — binding, not a question.
