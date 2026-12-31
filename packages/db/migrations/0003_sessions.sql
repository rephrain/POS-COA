ALTER TABLE users
  -- Null while a secret is stored but not yet confirmed with a first code.
  ADD COLUMN totp_enabled_at timestamptz,
  -- Time step of the last accepted code, so a code cannot be used twice.
  ADD COLUMN totp_last_step  bigint,
  ADD CHECK (totp_enabled_at IS NULL OR totp_secret IS NOT NULL);

-- Platform table without RLS: it is read to find out which tenant a request belongs to.
CREATE TABLE sessions (
  id               uuid        PRIMARY KEY DEFAULT uuidv7(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  user_id          uuid        NOT NULL REFERENCES users (id),
  -- The company the user is working in. Null until one is chosen.
  tenant_id        uuid,
  token_hash       bytea       NOT NULL UNIQUE,
  totp_verified_at timestamptz,
  expires_at       timestamptz NOT NULL,
  revoked_at       timestamptz,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX ON sessions (user_id);

GRANT SELECT, INSERT, UPDATE ON sessions TO pos_app;
