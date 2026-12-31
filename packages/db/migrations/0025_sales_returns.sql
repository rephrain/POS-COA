-- Goods or services a customer gives back. A cashier drafts it, an owner or manager approves it.
CREATE TABLE sales_returns (
  id               uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id        uuid          NOT NULL REFERENCES tenants (id),
  created_at       timestamptz   NOT NULL DEFAULT now(),
  created_by       uuid          NOT NULL,
  version          integer       NOT NULL DEFAULT 1,
  -- Given when posted, so an abandoned draft leaves no gap.
  number           text,
  status           text          NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed')),
  doc_date         date          NOT NULL,
  posted_at        timestamptz,
  reverses_id      uuid,
  reversed_by_id   uuid,
  sale_id          uuid          NOT NULL,
  -- Where the goods come back and whose drawer gives the cash. Not always the shift of the sale.
  shift_id         uuid          NOT NULL,
  -- Used first when the sale was paid in several ways. Null if nothing was paid.
  refund_method_id uuid,
  -- After discount and before tax.
  subtotal         numeric(19,4) NOT NULL CHECK (subtotal >= 0 AND subtotal <> 'NaN'),
  tax              numeric(19,4) NOT NULL CHECK (tax >= 0 AND tax <> 'NaN'),
  -- What cash rounding added to the refund, or took off it.
  rounding         numeric(19,4) NOT NULL CHECK (rounding <> 'NaN'),
  total            numeric(19,4) NOT NULL CHECK (total >= 0 AND total <> 'NaN'),
  note             text          CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, reverses_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES sales_returns (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by_id) REFERENCES sales_returns (tenant_id, id),
  FOREIGN KEY (tenant_id, sale_id) REFERENCES sales (tenant_id, id),
  FOREIGN KEY (tenant_id, shift_id) REFERENCES cash_shifts (tenant_id, id),
  FOREIGN KEY (tenant_id, refund_method_id) REFERENCES payment_methods (tenant_id, id),
  CONSTRAINT sales_returns_total CHECK (total = subtotal + tax + rounding),
  CHECK ((status = 'draft') = (number IS NULL)),
  CHECK ((status = 'draft') = (posted_at IS NULL)),
  CHECK ((status = 'reversed') = (reversed_by_id IS NOT NULL)),
  -- A reversal is posted at once and cannot itself be reversed.
  CHECK (reverses_id IS NULL OR status = 'posted')
);
CREATE INDEX ON sales_returns (tenant_id, doc_date);
CREATE INDEX ON sales_returns (tenant_id, sale_id);
CREATE INDEX ON sales_returns (tenant_id, shift_id);
CREATE INDEX ON sales_returns (tenant_id, refund_method_id);
CREATE INDEX ON sales_returns (tenant_id, created_by);
SELECT protect_tenant_table('sales_returns');
GRANT SELECT, INSERT, UPDATE (version, number, status, doc_date, posted_at, reversed_by_id, shift_id,
  refund_method_id, subtotal, tax, rounding, total, note) ON sales_returns TO pos_app;
CREATE TRIGGER posted BEFORE UPDATE OR DELETE ON sales_returns
  FOR EACH ROW EXECUTE FUNCTION protect_document();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON sales_returns
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE sales_return_lines (
  id           uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id    uuid          NOT NULL REFERENCES tenants (id),
  created_at   timestamptz   NOT NULL DEFAULT now(),
  created_by   uuid          NOT NULL,
  parent_id    uuid          NOT NULL,
  line_no      integer       NOT NULL CHECK (line_no > 0),
  sale_line_id uuid          NOT NULL,
  qty          numeric(19,4) NOT NULL CHECK (qty > 0 AND qty <> 'NaN'),
  -- False for damaged goods, which are written off as soon as they are back.
  restock      boolean       NOT NULL,
  net_amount   numeric(19,4) NOT NULL CHECK (net_amount >= 0 AND net_amount <> 'NaN'),
  tax_amount   numeric(19,4) NOT NULL CHECK (tax_amount >= 0 AND tax_amount <> 'NaN'),
  -- The part of the cost of the sale that came back. Null for a service, and until posted.
  cost         numeric(19,4) CHECK (cost >= 0 AND cost <> 'NaN'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, parent_id, line_no),
  UNIQUE (tenant_id, parent_id, sale_line_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES sales_returns (tenant_id, id),
  FOREIGN KEY (tenant_id, sale_line_id) REFERENCES sale_lines (tenant_id, id)
);
CREATE INDEX ON sales_return_lines (tenant_id, sale_line_id);
SELECT protect_tenant_table('sales_return_lines');
GRANT SELECT, INSERT, DELETE, UPDATE (net_amount, tax_amount, cost) ON sales_return_lines TO pos_app;
CREATE TRIGGER draft_only BEFORE INSERT OR UPDATE OR DELETE ON sales_return_lines
  FOR EACH ROW EXECUTE FUNCTION protect_document_line('sales_returns');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON sales_return_lines
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- The money given back, by the ways the sale was paid.
CREATE TABLE sales_return_refunds (
  id            uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id     uuid          NOT NULL REFERENCES tenants (id),
  created_at    timestamptz   NOT NULL DEFAULT now(),
  created_by    uuid          NOT NULL,
  parent_id     uuid          NOT NULL,
  line_no       integer       NOT NULL CHECK (line_no > 0),
  method_id     uuid          NOT NULL,
  amount        numeric(19,4) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'),
  -- The payout that kept back this card, e-wallet or QR refund.
  settlement_id uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, parent_id, line_no),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES sales_returns (tenant_id, id),
  FOREIGN KEY (tenant_id, method_id) REFERENCES payment_methods (tenant_id, id),
  FOREIGN KEY (tenant_id, settlement_id) REFERENCES settlements (tenant_id, id)
);
CREATE INDEX ON sales_return_refunds (tenant_id, method_id);
CREATE INDEX ON sales_return_refunds (tenant_id, settlement_id);
SELECT protect_tenant_table('sales_return_refunds');
GRANT SELECT, INSERT, DELETE, UPDATE (settlement_id) ON sales_return_refunds TO pos_app;
CREATE TRIGGER draft_only BEFORE INSERT OR DELETE ON sales_return_refunds
  FOR EACH ROW EXECUTE FUNCTION protect_document_line('sales_returns');
CREATE TRIGGER draft_only_change BEFORE UPDATE ON sales_return_refunds
  FOR EACH ROW WHEN (to_jsonb(OLD) - 'settlement_id' IS DISTINCT FROM to_jsonb(NEW) - 'settlement_id')
  EXECUTE FUNCTION protect_document_line('sales_returns');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON sales_return_refunds
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
