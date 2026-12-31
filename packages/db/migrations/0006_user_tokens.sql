-- An invited person has a user row, but no password until they accept.
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
ALTER TABLE users DROP CONSTRAINT users_status_check;
ALTER TABLE users
  ADD CONSTRAINT users_status_check CHECK (status IN ('invited', 'active', 'disabled')),
  ADD CHECK ((status = 'invited') = (password_hash IS NULL));

ALTER TABLE memberships ADD COLUMN version integer NOT NULL DEFAULT 1;

-- One-time links sent by email. Platform table without RLS: a link is opened before sign-in,
-- so it is read before a tenant is known. revoked_at is set when a link is used or withdrawn.
CREATE TABLE user_tokens (
  id         uuid        PRIMARY KEY DEFAULT uuidv7(),
  created_at timestamptz NOT NULL DEFAULT now(),
  user_id    uuid        NOT NULL REFERENCES users (id),
  purpose    text        NOT NULL CHECK (purpose IN ('password_reset', 'invitation')),
  token_hash bytea       NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  -- Invitations only: the company, the role offered and who invited.
  tenant_id  uuid        REFERENCES tenants (id),
  role       text        CHECK (role IN ('owner', 'accountant', 'manager', 'cashier')),
  created_by uuid,
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  CHECK (num_nonnulls(tenant_id, role, created_by) = CASE purpose WHEN 'invitation' THEN 3 ELSE 0 END)
);
-- A new link replaces the one before it.
CREATE UNIQUE INDEX ON user_tokens (user_id, purpose, tenant_id) NULLS NOT DISTINCT
  WHERE revoked_at IS NULL;
CREATE INDEX ON user_tokens (tenant_id);

GRANT SELECT, INSERT, UPDATE ON user_tokens TO pos_app;
