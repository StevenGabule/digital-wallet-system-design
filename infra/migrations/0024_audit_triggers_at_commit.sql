-- Split 13's two audit triggers (0019) fire at COMMIT instead of at the end of each
-- statement. Same functions, same rows, same transaction; only the moment moves.
--
-- Why. Postgres SSI records an index read as a lock on the whole btree leaf PAGE. Every
-- append reads its chain head through ledger_mutations_chain_uniq, then inserts beside it.
-- Two SERIALIZABLE transactions appending to DIFFERENT chains whose heads share a leaf page
-- each read the page the other later writes: a read/write cycle over no shared data, and
-- Postgres cancels one with 40001. Statement-time triggers spread a posting's appends over
-- its INSERT and each balance UPDATE, with round trips between, so "A appends, B appends,
-- A appends again" is an ordinary interleaving.
--
-- Where it bites: wherever chains are short, because then neighbouring heads share pages.
-- In production that is the period after launch until each of the 1024 shard chains
-- outgrows a page. In the test fleet it is permanent: every suite starts fresh chains in
-- the one GLOBAL audit store (0019 D3 keeps suites' chains apart logically, not
-- physically), so suites cancel each other's postings. CI failed on exactly this — a suite
-- that runs one transaction at a time exhausted all five retries.
--
-- Deferred, a transaction's appends run as one burst at commit. The head read and the
-- insert then sit at the transaction's serialization point, so an edge through a shared
-- page can only run from an earlier committer to a later one, which SSI does not cancel.
-- Proven by the audit-store test "two schemas appending to adjacent chains both commit".
--
-- Unchanged guarantees:
--   - An unauditable write still cannot commit. Plan D4's 40001 now comes from COMMIT, and
--     withTransaction already retries a 40001 raised there.
--   - Attribution. The actor GUCs are transaction-scoped and set at BEGIN; the one place
--     that re-sets one mid-transaction (05's webhook apply) does so before its first write.
--     A future re-set AFTER a write would relabel that write — set context first.
--   - Coverage of partitions. On Postgres 16 a constraint trigger on the partitioned
--     parent is cloned to every existing and future partition, as the plain trigger was.
--
-- ponytail: two commits whose bursts overlap can still cancel one (rare; one retry). Upgrade
-- trigger: 40001s from audit appends at steady state — then give each chain a head row so
-- the append stops scanning a shared index at all.

DROP TRIGGER ledger_entries_audit ON ledger_entries;
CREATE CONSTRAINT TRIGGER ledger_entries_audit AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION audit.on_ledger_entry();

DROP TRIGGER accounts_audit ON accounts;
CREATE CONSTRAINT TRIGGER accounts_audit AFTER UPDATE ON accounts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.balance_cents IS DISTINCT FROM NEW.balance_cents
     OR OLD.pending_cents IS DISTINCT FROM NEW.pending_cents
     OR OLD.status        IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION audit.on_account_change();
