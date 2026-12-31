CREATE TABLE customers (
  id                 uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id          uuid          NOT NULL REFERENCES tenants (id),
  created_at         timestamptz   NOT NULL DEFAULT now(),
  created_by         uuid          NOT NULL,
  active             boolean       NOT NULL DEFAULT true,
  version            integer       NOT NULL DEFAULT 1,
  name               text          NOT NULL CHECK (name <> ''),
  code               text          NOT NULL CHECK (code ~ '^[!-~]{1,20}$'),
  phone              text          CHECK (phone <> ''),
  email              text          CHECK (email LIKE '%_@_%'),
  tax_number         text          CHECK (tax_number <> ''),
  payment_terms_days integer       NOT NULL DEFAULT 0 CHECK (payment_terms_days BETWEEN 0 AND 365),
  credit_limit       numeric(19,4) CHECK (credit_limit >= 0 AND credit_limit <> 'NaN'),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX customers_code ON customers (tenant_id, lower(code));
SELECT protect_tenant_table('customers');
GRANT SELECT, INSERT, UPDATE (name, active, version, code, phone, email, tax_number,
  payment_terms_days, credit_limit) ON customers TO pos_app;
COMMENT ON COLUMN customers.credit_limit IS 'Null means no limit, and 0 means no credit';

CREATE TABLE suppliers (
  id                 uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id          uuid          NOT NULL REFERENCES tenants (id),
  created_at         timestamptz   NOT NULL DEFAULT now(),
  created_by         uuid          NOT NULL,
  active             boolean       NOT NULL DEFAULT true,
  version            integer       NOT NULL DEFAULT 1,
  name               text          NOT NULL CHECK (name <> ''),
  code               text          NOT NULL CHECK (code ~ '^[!-~]{1,20}$'),
  phone              text          CHECK (phone <> ''),
  email              text          CHECK (email LIKE '%_@_%'),
  tax_number         text          CHECK (tax_number <> ''),
  payment_terms_days integer       NOT NULL DEFAULT 0 CHECK (payment_terms_days BETWEEN 0 AND 365),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX suppliers_code ON suppliers (tenant_id, lower(code));
SELECT protect_tenant_table('suppliers');
GRANT SELECT, INSERT, UPDATE (name, active, version, code, phone, email, tax_number,
  payment_terms_days) ON suppliers TO pos_app;

-- Adding a foreign key reads both tables, which forced RLS would block.
ALTER TABLE customers NO FORCE ROW LEVEL SECURITY;
ALTER TABLE suppliers NO FORCE ROW LEVEL SECURITY;
ALTER TABLE items NO FORCE ROW LEVEL SECURITY;
ALTER TABLE items
  ADD COLUMN preferred_supplier_id uuid,
  ADD FOREIGN KEY (tenant_id, preferred_supplier_id) REFERENCES suppliers (tenant_id, id);
ALTER TABLE items FORCE ROW LEVEL SECURITY;
CREATE INDEX ON items (tenant_id, preferred_supplier_id);
GRANT UPDATE (preferred_supplier_id) ON items TO pos_app;

-- Whose receivable or payable a line is, so control accounts can be matched per partner.
ALTER TABLE journal_lines NO FORCE ROW LEVEL SECURITY;
ALTER TABLE journal_lines
  ADD COLUMN customer_id uuid,
  ADD COLUMN supplier_id uuid,
  ADD FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  ADD FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id),
  ADD CONSTRAINT journal_lines_one_partner CHECK (customer_id IS NULL OR supplier_id IS NULL);
ALTER TABLE journal_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
ALTER TABLE suppliers FORCE ROW LEVEL SECURITY;
CREATE INDEX ON journal_lines (tenant_id, customer_id) WHERE customer_id IS NOT NULL;
CREATE INDEX ON journal_lines (tenant_id, supplier_id) WHERE supplier_id IS NOT NULL;
