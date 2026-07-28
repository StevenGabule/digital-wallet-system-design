-- Amendment 12.1 (R7). `id` matches @app/core's 'usr' prefix and the 12.16 `sub` grammar,
-- so an auth subject can be used as a users.id without translation. The character class is
-- Crockford base32 (no i, l, o, u) to match @app/core's generator and isId() exactly — a
-- looser CHECK here would accept ids that isId() then rejects.
CREATE TABLE users (
    id         TEXT        PRIMARY KEY,
    handle     TEXT        UNIQUE,
    phone_e164 TEXT        UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT users_id_shape     CHECK (id ~ '^usr_[0-9abcdefghjkmnpqrstvwxyz]{16}$'),
    CONSTRAINT users_handle_shape CHECK (handle ~ '^[a-z0-9_]{3,30}$'),
    CONSTRAINT users_phone_shape  CHECK (phone_e164 ~ '^\+[1-9][0-9]{1,14}$')
);
