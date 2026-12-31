-- There is no DELETE grant below, and UPDATE is limited to the columns people may edit. The app
-- therefore cannot delete an account, or change its type, parent or system status.

CREATE TABLE accounts (
  id         uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid        NOT NULL REFERENCES tenants (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid        NOT NULL,
  active     boolean     NOT NULL DEFAULT true,
  version    integer     NOT NULL DEFAULT 1,
  code       text        NOT NULL CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9.-]{0,19}$'),
  name       text        NOT NULL CHECK (name <> ''),
  type       text        NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  parent_id  uuid        CHECK (parent_id <> id),
  is_system  boolean     NOT NULL DEFAULT false,
  is_control boolean     NOT NULL DEFAULT false,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, id, type),
  UNIQUE (tenant_id, code),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  -- A sub-account always has the type of its parent.
  FOREIGN KEY (tenant_id, parent_id, type) REFERENCES accounts (tenant_id, id, type),
  CHECK (is_system OR NOT is_control),
  CHECK (active OR NOT is_system)
);
CREATE INDEX ON accounts (tenant_id, parent_id);
SELECT protect_tenant_table('accounts');
GRANT SELECT, INSERT, UPDATE (code, name, active, version) ON accounts TO pos_app;

-- Posting rules find accounts by role. This foreign key also stops the table owner from
-- deleting a system account.
CREATE TABLE account_roles (
  id         uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid        NOT NULL REFERENCES tenants (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid        NOT NULL,
  role       text        NOT NULL CHECK (role IN (
    'CASH', 'BANK', 'CLEARING', 'AR', 'INVENTORY', 'TAX_IN', 'AP', 'GRNI', 'TAX_OUT', 'CAPITAL',
    'DRAWINGS', 'RETAINED', 'OPENING', 'SALES', 'SALES_RETURN', 'SALES_DISCOUNT', 'OTHER_INCOME',
    'COGS', 'PPV', 'SHRINKAGE', 'OPEX', 'BAD_DEBT', 'FEES', 'ROUNDING')),
  account_id uuid        NOT NULL,
  UNIQUE (tenant_id, role),
  UNIQUE (tenant_id, account_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id)
);
SELECT protect_tenant_table('account_roles');
GRANT SELECT, INSERT ON account_roles TO pos_app;

-- Rate and inclusive cannot be edited, because past documents refer to the tax code.
CREATE TABLE tax_codes (
  id         uuid         PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid         NOT NULL REFERENCES tenants (id),
  created_at timestamptz  NOT NULL DEFAULT now(),
  created_by uuid         NOT NULL,
  active     boolean      NOT NULL DEFAULT true,
  version    integer      NOT NULL DEFAULT 1,
  name       text         NOT NULL CHECK (name <> ''),
  rate       numeric(7,4) NOT NULL CHECK (rate BETWEEN 0 AND 100),
  inclusive  boolean      NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
COMMENT ON COLUMN tax_codes.rate IS 'Percent, so 10 means 10%';
CREATE UNIQUE INDEX tax_codes_name ON tax_codes (tenant_id, lower(name));
SELECT protect_tenant_table('tax_codes');
GRANT SELECT, INSERT, UPDATE (name, active, version) ON tax_codes TO pos_app;

-- Kind and account cannot be edited, because past payments were posted to that account.
CREATE TABLE payment_methods (
  id         uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid        NOT NULL REFERENCES tenants (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid        NOT NULL,
  active     boolean     NOT NULL DEFAULT true,
  version    integer     NOT NULL DEFAULT 1,
  name       text        NOT NULL CHECK (name <> ''),
  kind       text        NOT NULL CHECK (kind IN ('cash', 'bank', 'clearing')),
  account_id uuid        NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id)
);
CREATE UNIQUE INDEX payment_methods_name ON payment_methods (tenant_id, lower(name));
CREATE INDEX ON payment_methods (tenant_id, account_id);
SELECT protect_tenant_table('payment_methods');
GRANT SELECT, INSERT, UPDATE (name, active, version) ON payment_methods TO pos_app;
