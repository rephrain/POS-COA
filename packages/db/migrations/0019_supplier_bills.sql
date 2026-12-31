CREATE TABLE supplier_bills (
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
  -- The number on the supplier's own bill.
  supplier_ref   text          CHECK (supplier_ref <> ''),
  due_date       date          NOT NULL,
  -- False when the tax cannot be claimed back, so that it is part of the cost.
  tax_creditable boolean       NOT NULL,
  -- With tax.
  total          numeric(19,4) NOT NULL CHECK (total >= 0 AND total <> 'NaN'),
  note           text          CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, reverses_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES supplier_bills (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by_id) REFERENCES supplier_bills (tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id),
  CHECK ((status = 'draft') = (number IS NULL)),
  CHECK ((status = 'draft') = (posted_at IS NULL)),
  CHECK ((status = 'reversed') = (reversed_by_id IS NOT NULL)),
  -- A reversal is posted at once and cannot itself be reversed.
  CHECK (reverses_id IS NULL OR status = 'posted'),
  CHECK (reverses_id IS NOT NULL OR due_date >= doc_date)
);
CREATE INDEX ON supplier_bills (tenant_id, doc_date);
CREATE INDEX ON supplier_bills (tenant_id, supplier_id);
SELECT protect_tenant_table('supplier_bills');
GRANT SELECT, INSERT, UPDATE (version, number, status, doc_date, posted_at, reversed_by_id,
  supplier_id, supplier_ref, due_date, tax_creditable, total, note) ON supplier_bills TO pos_app;
CREATE TRIGGER posted BEFORE UPDATE OR DELETE ON supplier_bills
  FOR EACH ROW EXECUTE FUNCTION protect_document();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON supplier_bills
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE bill_lines (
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
  price           numeric(19,4) NOT NULL CHECK (price >= 0 AND price <> 'NaN'),
  tax_code_id     uuid          NOT NULL,
  net_amount      numeric(19,4) NOT NULL CHECK (net_amount >= 0 AND net_amount <> 'NaN'),
  tax_base        numeric(19,4) NOT NULL CHECK (tax_base >= 0 AND tax_base <> 'NaN'),
  tax_rate        numeric(7,4)  NOT NULL CHECK (tax_rate >= 0 AND tax_rate <> 'NaN'),
  tax_amount      numeric(19,4) NOT NULL CHECK (tax_amount >= 0 AND tax_amount <> 'NaN'),
  -- What this line takes out of GRNI. Set when the bill is posted.
  received_value  numeric(19,4) CHECK (received_value >= 0 AND received_value <> 'NaN'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, parent_id, line_no),
  UNIQUE (tenant_id, parent_id, receipt_line_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES supplier_bills (tenant_id, id),
  FOREIGN KEY (tenant_id, receipt_line_id) REFERENCES receipt_lines (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id),
  FOREIGN KEY (tenant_id, tax_code_id) REFERENCES tax_codes (tenant_id, id)
);
CREATE INDEX ON bill_lines (tenant_id, receipt_line_id);
CREATE INDEX ON bill_lines (tenant_id, item_id);
SELECT protect_tenant_table('bill_lines');
GRANT SELECT, INSERT, DELETE, UPDATE (received_value) ON bill_lines TO pos_app;
CREATE TRIGGER draft_only BEFORE INSERT OR UPDATE OR DELETE ON bill_lines
  FOR EACH ROW EXECUTE FUNCTION protect_document_line('supplier_bills');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON bill_lines
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
