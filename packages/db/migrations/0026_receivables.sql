-- Sales on credit, what customers pay for them, and what is written off. New foreign keys read both
-- tables, which forced RLS would refuse without a tenant.
ALTER TABLE customers NO FORCE ROW LEVEL SECURITY;
ALTER TABLE sales NO FORCE ROW LEVEL SECURITY;
ALTER TABLE money_entries NO FORCE ROW LEVEL SECURITY;
ALTER TABLE sales_returns NO FORCE ROW LEVEL SECURITY;

ALTER TABLE sales
  ADD COLUMN customer_id uuid,
  ADD COLUMN due_date date,
  ADD FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  ADD CONSTRAINT sales_credit CHECK ((customer_id IS NULL) = (due_date IS NULL) AND due_date >= doc_date);
COMMENT ON COLUMN sales.customer_id IS 'Who owes the part of the total that has no payment. Null when all was paid';
CREATE INDEX ON sales (tenant_id, customer_id) WHERE customer_id IS NOT NULL;

ALTER TABLE sales_returns
  ADD COLUMN applied_amount numeric(19,4) NOT NULL DEFAULT 0,
  ADD CONSTRAINT sales_returns_applied CHECK (applied_amount >= 0 AND applied_amount <= total);
COMMENT ON COLUMN sales_returns.applied_amount IS 'The part that lowered what was open on the invoice. The rest was refunded';
GRANT UPDATE (applied_amount) ON sales_returns TO pos_app;

ALTER TABLE money_entries
  ADD COLUMN sale_id uuid,
  ADD FOREIGN KEY (tenant_id, sale_id) REFERENCES sales (tenant_id, id),
  DROP CONSTRAINT money_entries_accounts,
  ADD CONSTRAINT money_entries_accounts CHECK (CASE kind
    WHEN 'expense' THEN from_account_id IS NOT NULL AND to_account_id IS NOT NULL
    WHEN 'cash_transfer' THEN coalesce(from_account_id <> to_account_id, false)
    WHEN 'capital' THEN from_account_id IS NULL AND to_account_id IS NOT NULL
    WHEN 'drawings' THEN from_account_id IS NOT NULL AND to_account_id IS NULL
    WHEN 'opening_balance' THEN from_account_id IS NULL AND to_account_id IS NOT NULL
    WHEN 'supplier_refund' THEN from_account_id IS NULL AND to_account_id IS NOT NULL
    WHEN 'bad_debt' THEN from_account_id IS NULL AND to_account_id IS NULL
    ELSE false
  END),
  ADD CONSTRAINT money_entries_sale CHECK ((kind = 'bad_debt') = (sale_id IS NOT NULL));
COMMENT ON COLUMN money_entries.sale_id IS 'The invoice that is written off';
CREATE INDEX ON money_entries (tenant_id, sale_id) WHERE sale_id IS NOT NULL;
GRANT UPDATE (sale_id) ON money_entries TO pos_app;

ALTER TABLE sales_returns FORCE ROW LEVEL SECURITY;
ALTER TABLE money_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE sales FORCE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;

CREATE TABLE customer_receipts (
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
  customer_id    uuid          NOT NULL,
  method_id      uuid          NOT NULL,
  -- The drawer that took the cash. A reversal has the one that gave it back.
  shift_id       uuid,
  amount         numeric(19,4) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'),
  note           text          CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, reverses_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES customer_receipts (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by_id) REFERENCES customer_receipts (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  FOREIGN KEY (tenant_id, method_id) REFERENCES payment_methods (tenant_id, id),
  FOREIGN KEY (tenant_id, shift_id) REFERENCES cash_shifts (tenant_id, id),
  CHECK ((status = 'draft') = (number IS NULL)),
  CHECK ((status = 'draft') = (posted_at IS NULL)),
  CHECK ((status = 'reversed') = (reversed_by_id IS NOT NULL)),
  -- A reversal is posted at once and cannot itself be reversed.
  CHECK (reverses_id IS NULL OR status = 'posted')
);
CREATE INDEX ON customer_receipts (tenant_id, doc_date);
CREATE INDEX ON customer_receipts (tenant_id, customer_id);
CREATE INDEX ON customer_receipts (tenant_id, method_id);
CREATE INDEX ON customer_receipts (tenant_id, shift_id);
SELECT protect_tenant_table('customer_receipts');
GRANT SELECT, INSERT, UPDATE (version, number, status, posted_at, reversed_by_id) ON customer_receipts TO pos_app;
CREATE TRIGGER posted BEFORE UPDATE OR DELETE ON customer_receipts
  FOR EACH ROW EXECUTE FUNCTION protect_document();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON customer_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE receipt_allocations (
  id         uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid          NOT NULL REFERENCES tenants (id),
  created_at timestamptz   NOT NULL DEFAULT now(),
  created_by uuid          NOT NULL,
  parent_id  uuid          NOT NULL,
  line_no    integer       NOT NULL CHECK (line_no > 0),
  sale_id    uuid          NOT NULL,
  amount     numeric(19,4) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, parent_id, line_no),
  UNIQUE (tenant_id, parent_id, sale_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES customer_receipts (tenant_id, id),
  FOREIGN KEY (tenant_id, sale_id) REFERENCES sales (tenant_id, id)
);
CREATE INDEX ON receipt_allocations (tenant_id, sale_id);
SELECT protect_tenant_table('receipt_allocations');
GRANT SELECT, INSERT ON receipt_allocations TO pos_app;
CREATE TRIGGER draft_only BEFORE INSERT OR UPDATE OR DELETE ON receipt_allocations
  FOR EACH ROW EXECUTE FUNCTION protect_document_line('customer_receipts');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON receipt_allocations
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
