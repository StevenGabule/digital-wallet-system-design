# 10 — Implementation plan (reconciled against shipped 01–09)

Spec authoritative except where a shipped contract wins. Deltas below are the complete list.

## 1. Deltas from the spec

**D1 — one freeze mechanism, reconciled with 06's shipped freeze.** §6.7's "stage 10a merged
alongside 06" never happened: 06 shipped a RISK-STATE freeze (`risk_subject_state.frozen`,
enforced at the risk gate) that never touches `accounts.status`. Resolution: 10 ships the
account-level primitive (`account_freezes`, the ONLY writers of `accounts.status`, the
0016 guard trigger, `assertNotFrozen`), and 06's `freezeAccount`/`unfreezeAccount` now ALSO
call 10's primitive on the user's wallet in the same transaction — the risk state stays the
gate's fast-path signal; the account status is written by exactly one module (DoD 6,
literal). 06's unfreeze gains an optional `approvedByAgentId` threaded to the risk-origin
four-eyes release. `packages/risk` gains a dependency on `@app/support-ops`.

**D2 — 02's frozen semantics are RELAXED, not added.** Shipped `postEntries` rejects EVERY
leg touching a non-active account — stricter than §6.7, which requires inbound credits and
`reverses_ref_id` corrections to pass. Nothing shipped ever wrote `'frozen'`, so the change
regresses nothing: frozen now blocks only plain debits (credits pass; a group carrying
`reversesRefId` passes wholly); `closed` still blocks everything. The 0016 trigger is the
unbypassable duplicate of the same rule. `postEntries`' status check IS the edge in
practice — shipped money paths already surface its `account_frozen` 403; `assertNotFrozen`
ships for edges that want the friendly check earlier (recorded; no shipped call sites are
edited).

**D3 — chargebacks ride 05's shipped T11 relay.** 05 already parks the ledger effect for a
chargeback on a SETTLED saga and relays `card.chargeback.opened` ("10 owns what happens
next"); unsettled-saga chargebacks stay inside 05's rank lattice and never reach 10.
`ingestChargeback` is therefore an EVENT CONSUMER (own SQS queue + EventBridge rule, the
06/09 pattern), not a webhook-embedded call. The relay payload gains `providerEventId`
(additive); `networkCaseId := providerEventId` in v1 — the simulator mints no case ids
(open Q1: reason codes are a small allow-list constant; the sim's `reasonCode` passes
through).

**D4 — `transaction_status` gains `partially_reversed`** (ALTER TYPE; `reversed` already
exists). Header projection updated inside the executing transaction, per §6.3.

**D5 — 05's pinned `listActiveSagasForAccount` is added** (SELECT over `money_sagas` by
source/destination account, non-terminal states). **D6 — 07's pinned
`resolveMerchantPayoutAccount` is a direct `merchants` read** inside 10; no new 07 export.

**D7 — schema/service conventions follow the repo.** id CHECKs use the `LIKE 'xxx\_%'`
convention (`newId` mints 16-char crockford, not the spec's 12); `wallet_app` → `app_rw`;
the audit-reader path uses `SET ROLE wallet_audit_reader` on dedicated connections (roles
are NOLOGIN — 09 plan D7's recorded shape) rather than a second credentialed pool.

**D8 — registry re-pins:** prefixes `rvr`, `frz`, `spn`, `evd`, `agt` (re-pin #6); six
`support:*` scopes replace-alongside the seed `support:read/write` (re-pin).

**D9 — `services/support`** hosts both routers (customer `/v1/disputes` included) plus the
two sweepers, the chargeback consumer, and the hourly audit export on its tick.

**D10 — config knobs:** `SUPPORT_FOUR_EYES_THRESHOLD_CENTS` (50000),
`SUPPORT_CHARGEBACK_DEFAULT_RESPONSE_DAYS` (20), `SUPPORT_DISPUTE_FILING_WINDOW_DAYS` (60),
`SUPPORT_EVIDENCE_BUCKET`, `SUPPORT_AUDIT_EXPORT_BUCKET`. Evidence upload is a presigned
PUT (the presigner is installed).

**D11 — open Q2/Q3:** Reg E stays excluded (policy); written-off-position recovery linkage
deferred to 11 (recorded).

## 2. Stages

- **A** — migration 0016 (ledger indexes + freeze guard trigger + enum value + six tables +
  audit schema/chain/grants); prefix + scope re-pins; `@app/support-ops` pure core
  (`planReversal` leg math: mirror, pro-rata with deterministic residual, coverage
  substitution; the §6.6 transition table; four-eyes predicate); §9.4's unit half.
- **B** — freeze primitive + 02 relaxation + 06 wiring (D1/D2); reversal
  request/approve/reject/execute + `writeAudit` + `verifyAuditChain`; suspense positions;
  §9.1, §9.2, §9.3 (freeze/reversal concurrency), §9.4 integration, §9.6, §9.7 core.
- **C** — disputes lifecycle + chargeback consumer (D3) + representment + both sweepers +
  the two routers + as-of/correction-history + audit export + `services/support`;
  §9.3 rest, §9.5, §9.7 export, §9.8; DoD audit; verify-gated commit.
