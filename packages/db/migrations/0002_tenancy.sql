-- The role pos_app is created by deploy/initdb. It gets access table by table, so a new
-- table is unreachable until its migration grants it.
GRANT USAGE ON SCHEMA public TO pos_app;

-- Call this for every tenant table, in the migration that creates it.
CREATE FUNCTION protect_tenant_table(target regclass) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target);
  EXECUTE format(
    'CREATE POLICY tenant_isolation ON %s
       USING (tenant_id = current_setting(''app.tenant_id'')::uuid)
       WITH CHECK (tenant_id = current_setting(''app.tenant_id'')::uuid)', target);
END $$;
REVOKE EXECUTE ON FUNCTION protect_tenant_table(regclass) FROM PUBLIC;

-- Platform tables. They have no RLS because login reads them before a tenant is known.
-- Only the identity and tenancy modules may use them.
CREATE TABLE tenants (
  id                 uuid          PRIMARY KEY DEFAULT uuidv7(),
  created_at         timestamptz   NOT NULL DEFAULT now(),
  name               text          NOT NULL CHECK (name <> ''),
  slug               text          NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
  timezone           text          NOT NULL,
  currency           text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  decimals           smallint      NOT NULL CHECK (decimals BETWEEN 0 AND 4),
  cash_rounding_step numeric(19,4) NOT NULL DEFAULT 0 CHECK (cash_rounding_step >= 0),
  status             text          NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  go_live_date       date
);

CREATE TABLE users (
  id                uuid        PRIMARY KEY DEFAULT uuidv7(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  email             text        NOT NULL UNIQUE CHECK (email = lower(email) AND email LIKE '%_@_%'),
  password_hash     text        NOT NULL,
  totp_secret       bytea,
  is_platform_admin boolean     NOT NULL DEFAULT false,
  status            text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled'))
);
COMMENT ON COLUMN users.totp_secret IS 'Encrypted by the application';

CREATE TABLE memberships (
  id         uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid        NOT NULL REFERENCES tenants (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid        NOT NULL REFERENCES users (id),
  user_id    uuid        NOT NULL REFERENCES users (id),
  role       text        NOT NULL CHECK (role IN ('owner', 'accountant', 'manager', 'cashier')),
  active     boolean     NOT NULL DEFAULT true,
  -- Target of (tenant_id, created_by) in tenant tables, so an author always belongs to the tenant.
  UNIQUE (tenant_id, user_id)
);
CREATE INDEX ON memberships (user_id);

GRANT SELECT, INSERT, UPDATE ON tenants, users, memberships TO pos_app;

-- Adding a foreign key checks existing rows as the owner. With RLS forced, that check would
-- see only one tenant's rows, so lift FORCE while the table is locked by this transaction.
ALTER TABLE idempotency_keys NO FORCE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys
  ADD FOREIGN KEY (tenant_id) REFERENCES tenants (id),
  ADD FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id);
ALTER TABLE idempotency_keys FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_keys TO pos_app;
