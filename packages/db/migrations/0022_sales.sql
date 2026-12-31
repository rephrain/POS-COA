-- The customer, due date and shift come with credit sales and cash shifts.
CREATE TABLE sales (
  id             uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id      uuid          NOT NULL REFERENCES tenants (id),
  created_at     timestamptz   NOT NULL DEFAULT now(),
  created_by     uuid          NOT NULL,
  version        integer       NOT NULL DEFAULT 1,
  number         text,
  -- A sale is posted by the request that creates it, so a draft is never left behind.
  status         text          NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed')),
  doc_date       date          NOT NULL,
  posted_at      timestamptz,
  reverses_id    uuid,
  reversed_by_id uuid,
  register_id    uuid          NOT NULL,
  -- Subtotal and discount are before tax, also when prices contain it.
  subtotal       numeric(19,4) NOT NULL CHECK (subtotal >= 0 AND subtotal <> 'NaN'),
  discount       numeric(19,4) NOT NULL CHECK (discount >= 0 AND discount <= subtotal),
  tax            numeric(19,4) NOT NULL CHECK (tax >= 0 AND tax <> 'NaN'),
  -- What cash rounding added to the exact amount, or took off it.
  rounding       numeric(19,4) NOT NULL CHECK (rounding <> 'NaN'),
  total          numeric(19,4) NOT NULL CHECK (total >= 0 AND total <> 'NaN'),
  note           text          CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, reverses_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES sales (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by_id) REFERENCES sales (tenant_id, id),
  FOREIGN KEY (tenant_id, register_id) REFERENCES registers (tenant_id, id),
  CONSTRAINT sales_total CHECK (total = subtotal - discount + tax + rounding),
  CHECK ((status = 'draft') = (number IS NULL)),
  CHECK ((status = 'draft') = (posted_at IS NULL)),
  CHECK ((status = 'reversed') = (reversed_by_id IS NOT NULL)),
  -- A reversal is posted at once and cannot itself be reversed.
  CHECK (reverses_id IS NULL OR status = 'posted')
);
CREATE INDEX ON sales (tenant_id, doc_date);
CREATE INDEX ON sales (tenant_id, register_id);
CREATE INDEX ON sales (tenant_id, created_by);
SELECT protect_tenant_table('sales');
GRANT SELECT, INSERT, UPDATE (version, number, status, posted_at, reversed_by_id) ON sales TO pos_app;
CREATE TRIGGER posted BEFORE UPDATE OR DELETE ON sales
  FOR EACH ROW EXECUTE FUNCTION protect_document();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON sales
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE sale_lines (
  id          uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid          NOT NULL REFERENCES tenants (id),
  created_at  timestamptz   NOT NULL DEFAULT now(),
  created_by  uuid          NOT NULL,
  parent_id   uuid          NOT NULL,
  line_no     integer       NOT NULL CHECK (line_no > 0),
  item_id     uuid          NOT NULL,
  qty         numeric(19,4) NOT NULL CHECK (qty > 0 AND qty <> 'NaN'),
  -- Per unit, as the customer sees it: with tax if the tax code says prices contain it.
  price       numeric(19,4) NOT NULL CHECK (price >= 0 AND price <> 'NaN'),
  -- For the whole line, as the customer sees it.
  discount    numeric(19,4) NOT NULL CHECK (discount >= 0 AND discount <> 'NaN'),
  tax_code_id uuid          NOT NULL,
  -- After discount and before tax.
  net_amount  numeric(19,4) NOT NULL CHECK (net_amount >= 0 AND net_amount <> 'NaN'),
  tax_base    numeric(19,4) NOT NULL CHECK (tax_base >= 0 AND tax_base <> 'NaN'),
  tax_rate    numeric(7,4)  NOT NULL CHECK (tax_rate >= 0 AND tax_rate <> 'NaN'),
  tax_amount  numeric(19,4) NOT NULL CHECK (tax_amount >= 0 AND tax_amount <> 'NaN'),
  -- To look at. The exact cost is the value of the stock movement. Null for a service.
  unit_cost   numeric(19,4) CHECK (unit_cost >= 0 AND unit_cost <> 'NaN'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, parent_id, line_no),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES sales (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id),
  FOREIGN KEY (tenant_id, tax_code_id) REFERENCES tax_codes (tenant_id, id)
);
CREATE INDEX ON sale_lines (tenant_id, item_id);
CREATE INDEX ON sale_lines (tenant_id, tax_code_id);
SELECT protect_tenant_table('sale_lines');
GRANT SELECT, INSERT, UPDATE (unit_cost) ON sale_lines TO pos_app;
CREATE TRIGGER draft_only BEFORE INSERT OR UPDATE OR DELETE ON sale_lines
  FOR EACH ROW EXECUTE FUNCTION protect_document_line('sales');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON sale_lines
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE sale_payments (
  id         uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid          NOT NULL REFERENCES tenants (id),
  created_at timestamptz   NOT NULL DEFAULT now(),
  created_by uuid          NOT NULL,
  parent_id  uuid          NOT NULL,
  line_no    integer       NOT NULL CHECK (line_no > 0),
  method_id  uuid          NOT NULL,
  -- Without change given back.
  amount     numeric(19,4) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'),
  -- Such as the approval code of a card payment.
  reference  text          CHECK (reference <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, parent_id, line_no),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES sales (tenant_id, id),
  FOREIGN KEY (tenant_id, method_id) REFERENCES payment_methods (tenant_id, id)
);
CREATE INDEX ON sale_payments (tenant_id, method_id);
SELECT protect_tenant_table('sale_payments');
GRANT SELECT, INSERT ON sale_payments TO pos_app;
CREATE TRIGGER draft_only BEFORE INSERT OR UPDATE OR DELETE ON sale_payments
  FOR EACH ROW EXECUTE FUNCTION protect_document_line('sales');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON sale_payments
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
