CREATE TABLE supplier_payments (
  id             uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id      uuid          NOT NULL REFERENCES tenants (id),
  created_at     timestamptz   NOT NULL DEFAULT now(),
  created_by     uuid          NOT NULL,
  version        integer       NOT NULL DEFAULT 1,
  -- Given when posted, so an abandoned draft leaves no gap.
  number         text,
  status         text          NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed')),
  doc_date       date          NOT NULL,
  posted_at      timestamptz,
  reverses_id    uuid,
  reversed_by_id uuid,
  supplier_id    uuid          NOT NULL,
  -- Null when the bills are paid with supplier credit only.
  method_id      uuid,
  -- The money paid. If the bills add up to more, the rest is supplier credit.
  amount         numeric(19,4) NOT NULL CHECK (amount >= 0 AND amount <> 'NaN'),
  note           text          CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, reverses_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES supplier_payments (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by_id) REFERENCES supplier_payments (tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id),
  FOREIGN KEY (tenant_id, method_id) REFERENCES payment_methods (tenant_id, id),
  CHECK ((amount = 0) = (method_id IS NULL)),
  CHECK ((status = 'draft') = (number IS NULL)),
  CHECK ((status = 'draft') = (posted_at IS NULL)),
  CHECK ((status = 'reversed') = (reversed_by_id IS NOT NULL)),
  -- A reversal is posted at once and cannot itself be reversed.
  CHECK (reverses_id IS NULL OR status = 'posted')
);
CREATE INDEX ON supplier_payments (tenant_id, doc_date);
CREATE INDEX ON supplier_payments (tenant_id, supplier_id);
CREATE INDEX ON supplier_payments (tenant_id, method_id);
SELECT protect_tenant_table('supplier_payments');
GRANT SELECT, INSERT, UPDATE (version, number, status, doc_date, posted_at, reversed_by_id,
  supplier_id, method_id, amount, note) ON supplier_payments TO pos_app;
CREATE TRIGGER posted BEFORE UPDATE OR DELETE ON supplier_payments
  FOR EACH ROW EXECUTE FUNCTION protect_document();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON supplier_payments
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE payment_allocations (
  id              uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id       uuid          NOT NULL REFERENCES tenants (id),
  created_at      timestamptz   NOT NULL DEFAULT now(),
  created_by      uuid          NOT NULL,
  parent_id       uuid          NOT NULL,
  line_no         integer       NOT NULL CHECK (line_no > 0),
  bill_id         uuid          NOT NULL,
  amount          numeric(19,4) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, parent_id, line_no),
  UNIQUE (tenant_id, parent_id, bill_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES supplier_payments (tenant_id, id),
  FOREIGN KEY (tenant_id, bill_id) REFERENCES supplier_bills (tenant_id, id)
);
CREATE INDEX ON payment_allocations (tenant_id, bill_id);
SELECT protect_tenant_table('payment_allocations');
GRANT SELECT, INSERT, DELETE ON payment_allocations TO pos_app;
CREATE TRIGGER draft_only BEFORE INSERT OR UPDATE OR DELETE ON payment_allocations
  FOR EACH ROW EXECUTE FUNCTION protect_document_line('supplier_payments');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON payment_allocations
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE purchase_returns (
  id             uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id      uuid          NOT NULL REFERENCES tenants (id),
  created_at     timestamptz   NOT NULL DEFAULT now(),
  created_by     uuid          NOT NULL,
  version        integer       NOT NULL DEFAULT 1,
  -- Given when posted, so an abandoned draft leaves no gap.
  number         text,
  status         text          NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed')),
  doc_date       date          NOT NULL,
  posted_at      timestamptz,
  reverses_id    uuid,
  reversed_by_id uuid,
  supplier_id    uuid          NOT NULL,
  -- Null for goods that were not billed yet.
  bill_id        uuid,
  -- What the supplier credits, with tax. For unbilled goods, their part of GRNI.
  total          numeric(19,4) NOT NULL CHECK (total >= 0 AND total <> 'NaN'),
  -- The part that lowered what was open on the bill. The rest is supplier credit. Set when posted.
  applied_amount numeric(19,4) NOT NULL DEFAULT 0 CHECK (applied_amount >= 0 AND applied_amount <= total),
  note           text          CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, reverses_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES purchase_returns (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by_id) REFERENCES purchase_returns (tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id),
  FOREIGN KEY (tenant_id, bill_id) REFERENCES supplier_bills (tenant_id, id),
  CHECK (bill_id IS NOT NULL OR applied_amount = 0),
  CHECK ((status = 'draft') = (number IS NULL)),
  CHECK ((status = 'draft') = (posted_at IS NULL)),
  CHECK ((status = 'reversed') = (reversed_by_id IS NOT NULL)),
  -- A reversal is posted at once and cannot itself be reversed.
  CHECK (reverses_id IS NULL OR status = 'posted')
);
CREATE INDEX ON purchase_returns (tenant_id, doc_date);
CREATE INDEX ON purchase_returns (tenant_id, supplier_id);
CREATE INDEX ON purchase_returns (tenant_id, bill_id);
SELECT protect_tenant_table('purchase_returns');
GRANT SELECT, INSERT, UPDATE (version, number, status, doc_date, posted_at, reversed_by_id,
  supplier_id, bill_id, total, applied_amount, note) ON purchase_returns TO pos_app;
CREATE TRIGGER posted BEFORE UPDATE OR DELETE ON purchase_returns
  FOR EACH ROW EXECUTE FUNCTION protect_document();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON purchase_returns
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE purchase_return_lines (
  id              uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id       uuid          NOT NULL REFERENCES tenants (id),
  created_at      timestamptz   NOT NULL DEFAULT now(),
  created_by      uuid          NOT NULL,
  parent_id       uuid          NOT NULL,
  line_no         integer       NOT NULL CHECK (line_no > 0),
  receipt_line_id uuid          NOT NULL,
  item_id         uuid          NOT NULL,
  qty             numeric(19,4) NOT NULL CHECK (qty > 0 AND qty <> 'NaN'),
  -- Per unit, before tax.
  credit_price    numeric(19,4) NOT NULL CHECK (credit_price >= 0 AND credit_price <> 'NaN'),
  net_amount      numeric(19,4) NOT NULL CHECK (net_amount >= 0 AND net_amount <> 'NaN'),
  tax_amount      numeric(19,4) NOT NULL CHECK (tax_amount >= 0 AND tax_amount <> 'NaN'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, parent_id, line_no),
  UNIQUE (tenant_id, parent_id, receipt_line_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES purchase_returns (tenant_id, id),
  FOREIGN KEY (tenant_id, receipt_line_id) REFERENCES receipt_lines (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id)
);
CREATE INDEX ON purchase_return_lines (tenant_id, receipt_line_id);
CREATE INDEX ON purchase_return_lines (tenant_id, item_id);
SELECT protect_tenant_table('purchase_return_lines');
GRANT SELECT, INSERT, DELETE, UPDATE (net_amount, tax_amount) ON purchase_return_lines TO pos_app;
CREATE TRIGGER draft_only BEFORE INSERT OR UPDATE OR DELETE ON purchase_return_lines
  FOR EACH ROW EXECUTE FUNCTION protect_document_line('purchase_returns');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON purchase_return_lines
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- A supplier that pays back a credit is a money entry.
ALTER TABLE suppliers NO FORCE ROW LEVEL SECURITY;
ALTER TABLE money_entries NO FORCE ROW LEVEL SECURITY;
ALTER TABLE money_entries ADD COLUMN supplier_id uuid,
  ADD FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id);
ALTER TABLE money_entries DROP CONSTRAINT money_entries_accounts;
ALTER TABLE money_entries ADD CONSTRAINT money_entries_accounts CHECK (CASE kind
  WHEN 'expense' THEN from_account_id IS NOT NULL AND to_account_id IS NOT NULL
  WHEN 'cash_transfer' THEN coalesce(from_account_id <> to_account_id, false)
  WHEN 'capital' THEN from_account_id IS NULL AND to_account_id IS NOT NULL
  WHEN 'drawings' THEN from_account_id IS NOT NULL AND to_account_id IS NULL
  WHEN 'opening_balance' THEN from_account_id IS NULL AND to_account_id IS NOT NULL
  WHEN 'supplier_refund' THEN from_account_id IS NULL AND to_account_id IS NOT NULL
  ELSE false
END);
ALTER TABLE money_entries ADD CONSTRAINT money_entries_supplier
  CHECK ((kind = 'supplier_refund') = (supplier_id IS NOT NULL));
ALTER TABLE money_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE suppliers FORCE ROW LEVEL SECURITY;
CREATE INDEX ON money_entries (tenant_id, supplier_id);
GRANT UPDATE (supplier_id) ON money_entries TO pos_app;
