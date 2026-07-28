CREATE TABLE outbox_events (
    event_id       UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    seq            BIGINT      GENERATED ALWAYS AS IDENTITY,
    type           TEXT        NOT NULL,
    aggregate_id   TEXT        NOT NULL,
    payload        JSONB       NOT NULL,
    correlation_id TEXT        NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    claimed_at     TIMESTAMPTZ,
    claimed_by     TEXT,
    attempts       INTEGER     NOT NULL DEFAULT 0,
    last_error     TEXT,
    published_at   TIMESTAMPTZ,
    CONSTRAINT outbox_events_type_shape      CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
    CONSTRAINT outbox_events_aggregate_shape CHECK (length(aggregate_id) BETWEEN 1 AND 64),
    CONSTRAINT outbox_events_payload_object  CHECK (jsonb_typeof(payload) = 'object'),
    CONSTRAINT outbox_events_attempts_bounds CHECK (attempts >= 0),
    CONSTRAINT outbox_events_claim_coherent  CHECK ((claimed_at IS NULL) = (claimed_by IS NULL)),
    -- Amendment 12.16: the ambient correlation id is written verbatim; bound it here so an
    -- oversized value is a CHECK violation rather than an unbounded column. The LOWER bound
    -- matters too: an empty correlation_id silently breaks the trace this column exists for,
    -- and section 06 treats a missing ambient context as a programming error.
    CONSTRAINT outbox_events_correlation_len CHECK (length(correlation_id) BETWEEN 1 AND 64)
);

CREATE UNIQUE INDEX outbox_events_seq_key     ON outbox_events (seq);
CREATE INDEX        outbox_events_pending_idx ON outbox_events (seq)          WHERE published_at IS NULL;
CREATE INDEX        outbox_events_sweep_idx   ON outbox_events (published_at) WHERE published_at IS NOT NULL;

-- The dedupe contract is event_id. The publisher rewrites claim/attempt/publish columns;
-- nothing rewrites identity or content.
CREATE FUNCTION outbox_events_content_is_immutable() RETURNS trigger AS $$
BEGIN
    IF NEW.event_id <> OLD.event_id OR NEW.type <> OLD.type
       OR NEW.aggregate_id <> OLD.aggregate_id OR NEW.payload <> OLD.payload
       OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'outbox_events content columns are immutable (event_id=%)', OLD.event_id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER outbox_events_immutable BEFORE UPDATE ON outbox_events
    FOR EACH ROW EXECUTE FUNCTION outbox_events_content_is_immutable();
