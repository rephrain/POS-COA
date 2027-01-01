-- Tax settlements, the year-end close, and invoices and bills from before go-live. New foreign keys
-- read both tables, which forced RLS would refuse without a tenant.
ALTER TABLE sales NO FORCE ROW LEVEL SECURITY;
ALTER TABLE supplier_bills NO FORCE ROW LEVEL SECURITY;
ALTER TABLE money_entries NO FORCE ROW LEVEL SECURITY;

-- An opening invoice has no register, lines or payments. It can be overdue already.
ALTER TABLE sales
  ADD COLUMN is_opening boolean NOT NULL DEFAULT false,
  ALTER COLUMN register_id DROP NOT NULL,
  DROP CONSTRAINT sales_credit,
  ADD CONSTRAINT sales_credit CHECK (
    (customer_id IS NULL) = (due_date IS NULL) AND (is_opening OR due_date >= doc_date)),
  ADD CONSTRAINT sales_opening CHECK (
    is_opening = (register_id IS NULL)
    AND (NOT is_opening OR (customer_id IS NOT NULL AND shift_id IS NULL AND total > 0 AND total = subtotal)));
COMMENT ON COLUMN sales.is_opening IS 'What a customer still owed at go-live';

DO $$
DECLARE
  name text;
BEGIN
  SELECT conname INTO STRICT name FROM pg_constraint
  WHERE conrelid = 'supplier_bills'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%due_date >= doc_date%';
  EXECUTE format('ALTER TABLE supplier_bills DROP CONSTRAINT %I', name);
END $$;
ALTER TABLE supplier_bills
  ADD COLUMN is_opening boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT supplier_bills_due CHECK (reverses_id IS NOT NULL OR is_opening OR due_date >= doc_date),
  ADD CONSTRAINT supplier_bills_opening CHECK (
    NOT is_opening OR (method_id IS NULL AND NOT tax_creditable AND total > 0));
COMMENT ON COLUMN supplier_bills.is_opening IS 'What a supplier was still owed at go-live';

CREATE TABLE tax_settlements (
  id             uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id      uuid          NOT NULL REFERENCES tenants (id),
  created_at     timestamptz   NOT NULL DEFAULT now(),
  created_by     uuid          NOT NULL,
  version        integer       NOT NULL DEFAULT 1,
  number         text,
  -- Posted by the request that creates it, so a draft is never left behind.
  status         text          NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed')),
  doc_date       date          NOT NULL,
  posted_at      timestamptz,
  reverses_id    uuid,
  reversed_by_id uuid,
  from_date      date          NOT NULL,
  to_date        date          NOT NULL,
  -- Below zero when more came back than was sold or bought.
  output         numeric(19,4) NOT NULL CHECK (output <> 'NaN'),
  -- What the tax return claims. The rest stays for a later one.
  input          numeric(19,4) NOT NULL CHECK (input <> 'NaN'),
  due            numeric(19,4) NOT NULL CHECK (due >= 0 AND due <> 'NaN'),
  -- The tax on the books at go-live: not settled yet, and settled but not paid.
  is_opening     boolean       NOT NULL DEFAULT false,
  note           text          CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, reverses_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES tax_settlements (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by_id) REFERENCES tax_settlements (tenant_id, id),
  CHECK ((status = 'draft') = (number IS NULL)),
  CHECK ((status = 'draft') = (posted_at IS NULL)),
  CHECK ((status = 'reversed') = (reversed_by_id IS NOT NULL)),
  -- A reversal is posted at once and cannot itself be reversed.
  CHECK (reverses_id IS NULL OR status = 'posted'),
  CHECK (from_date <= to_date AND doc_date = to_date),
  CONSTRAINT tax_settlements_due CHECK (CASE WHEN is_opening
    THEN output >= 0 AND input >= 0 AND output + input + due > 0
    ELSE due = output - least(input, output) END),
  -- No day is settled twice. Reversing makes room for another.
  CONSTRAINT tax_settlements_overlap
    EXCLUDE USING gist (tenant_id WITH =, daterange(from_date, to_date, '[]') WITH &&)
    WHERE (status = 'posted' AND reverses_id IS NULL AND NOT is_opening)
);
CREATE INDEX ON tax_settlements (tenant_id, doc_date);
CREATE UNIQUE INDEX tax_settlements_opening ON tax_settlements (tenant_id)
  WHERE is_opening AND status = 'posted' AND reverses_id IS NULL;
SELECT protect_tenant_table('tax_settlements');
GRANT SELECT, INSERT, UPDATE (version, number, status, posted_at, reversed_by_id) ON tax_settlements TO pos_app;
CREATE TRIGGER posted BEFORE UPDATE OR DELETE ON tax_settlements
  FOR EACH ROW EXECUTE FUNCTION protect_document();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON tax_settlements
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

ALTER TABLE tax_settlements NO FORCE ROW LEVEL SECURITY;
ALTER TABLE money_entries
  ADD COLUMN tax_settlement_id uuid,
  ADD FOREIGN KEY (tenant_id, tax_settlement_id) REFERENCES tax_settlements (tenant_id, id),
  DROP CONSTRAINT money_entries_accounts,
  ADD CONSTRAINT money_entries_accounts CHECK (CASE kind
    WHEN 'expense' THEN from_account_id IS NOT NULL AND to_account_id IS NOT NULL
    WHEN 'cash_transfer' THEN coalesce(from_account_id <> to_account_id, false)
    WHEN 'capital' THEN from_account_id IS NULL AND to_account_id IS NOT NULL
    WHEN 'drawings' THEN from_account_id IS NOT NULL AND to_account_id IS NULL
    WHEN 'opening_balance' THEN from_account_id IS NULL AND to_account_id IS NOT NULL
    WHEN 'supplier_refund' THEN from_account_id IS NULL AND to_account_id IS NOT NULL
    WHEN 'bad_debt' THEN from_account_id IS NULL AND to_account_id IS NULL
    WHEN 'tax_payment' THEN from_account_id IS NOT NULL AND to_account_id IS NULL
    ELSE false
  END),
  ADD CONSTRAINT money_entries_tax CHECK ((kind = 'tax_payment') = (tax_settlement_id IS NOT NULL));
COMMENT ON COLUMN money_entries.tax_settlement_id IS 'The settlement whose tax is paid';
CREATE INDEX ON money_entries (tenant_id, tax_settlement_id) WHERE tax_settlement_id IS NOT NULL;
GRANT UPDATE (tax_settlement_id) ON money_entries TO pos_app;

ALTER TABLE tax_settlements FORCE ROW LEVEL SECURITY;
ALTER TABLE money_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE supplier_bills FORCE ROW LEVEL SECURITY;
ALTER TABLE sales FORCE ROW LEVEL SECURITY;

CREATE TABLE year_closes (
  id             uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id      uuid          NOT NULL REFERENCES tenants (id),
  created_at     timestamptz   NOT NULL DEFAULT now(),
  created_by     uuid          NOT NULL,
  version        integer       NOT NULL DEFAULT 1,
  number         text,
  -- Posted by the request that creates it, so a draft is never left behind.
  status         text          NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed')),
  doc_date       date          NOT NULL,
  posted_at      timestamptz,
  reverses_id    uuid,
  reversed_by_id uuid,
  year           integer       NOT NULL CHECK (year BETWEEN 2000 AND 9999),
  -- Below zero for a loss.
  net_profit     numeric(19,4) NOT NULL CHECK (net_profit <> 'NaN'),
  drawings       numeric(19,4) NOT NULL CHECK (drawings <> 'NaN'),
  -- Why it was reversed.
  note           text          CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, reverses_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES year_closes (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by_id) REFERENCES year_closes (tenant_id, id),
  CHECK ((status = 'draft') = (number IS NULL)),
  CHECK ((status = 'draft') = (posted_at IS NULL)),
  CHECK ((status = 'reversed') = (reversed_by_id IS NOT NULL)),
  -- A reversal is posted at once and cannot itself be reversed.
  CHECK (reverses_id IS NULL OR status = 'posted'),
  CHECK (doc_date = make_date(year, 12, 31))
);
CREATE UNIQUE INDEX year_closes_once ON year_closes (tenant_id, year)
  WHERE status = 'posted' AND reverses_id IS NULL;
SELECT protect_tenant_table('year_closes');
GRANT SELECT, INSERT, UPDATE (version, number, status, posted_at, reversed_by_id) ON year_closes TO pos_app;
CREATE TRIGGER posted BEFORE UPDATE OR DELETE ON year_closes
  FOR EACH ROW EXECUTE FUNCTION protect_document();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON year_closes
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
