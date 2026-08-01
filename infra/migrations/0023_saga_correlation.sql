-- Split 13's §6.1 conformance fix, scoped to 05 (13-observability-audit/plan.md D19):
-- "one correlationId per causal chain, minted once, NEVER re-minted" — but 05's worker
-- minted a fresh id per turn because the saga never persisted its causal id, so a top-up's
-- ledger postings audited under ids no client ever held. The saga now carries the id its
-- originating request minted; the worker and the webhook-apply step re-enter it.
ALTER TABLE money_sagas ADD COLUMN correlation_id text NULL
  CHECK (correlation_id IS NULL OR length(correlation_id) BETWEEN 1 AND 64);
