-- Split 02 §3.2. 1024 logical shards. v1 routes all of them to one writer; crossing a
-- writer's TPS ceiling then becomes "move shards 512..1023 to writer 2", a migration against
-- a column that already exists rather than a retrofit onto 14.6B rows.
--
-- md5, NOT hashtext. hashtext is an internal function with no cross-major-version stability
-- guarantee, and a shard key that silently changes value under a Postgres upgrade relocates
-- every row's logical home at once. md5 is deterministic across versions, platforms and
-- languages — which also means an offline resharding tool can compute the same shard with no
-- database connection. `ledger.schema.int.test.ts` proves that by recomputing md5 in
-- TypeScript and comparing, rather than freezing this function's own output.
--
-- IMMUTABLE is load-bearing beyond optimisation: accounts.shard is a STORED generated column
-- and Postgres refuses a non-immutable expression there.
CREATE FUNCTION shard_of(account_id text) RETURNS smallint
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT (('x' || substr(md5(account_id), 1, 8))::bit(32)::int & 1023)::smallint
  $$;
