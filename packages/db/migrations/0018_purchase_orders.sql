CREATE TABLE purchase_orders (
  id          uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid        NOT NULL REFERENCES tenants (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid        NOT NULL,
  version     integer     NOT NULL DEFAULT 1,
  -- Given when approved, so an abandoned draft leaves no gap.
  number      text,
  status      text        NOT NULL DEFAULT 'draft'
              CHECK (status IN ('draft', 'approved', 'partial', 'closed', 'cancelled')),
  doc_date    date        NOT NULL,
  supplier_id uuid        NOT NULL,
  note        text        CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id),
  CHECK (CASE status WHEN 'draft' THEN number IS NULL WHEN 'cancelled' THEN true ELSE number IS NOT NULL END)
);
COMMENT ON TABLE purchase_orders IS 'Posts nothing, so it is approved, closed or cancelled instead of posted or reversed';
CREATE INDEX ON purchase_orders (tenant_id, doc_date);
CREATE INDEX ON purchase_orders (tenant_id, supplier_id);
SELECT protect_tenant_table('purchase_orders');
GRANT SELECT, INSERT, UPDATE (version, number, status, doc_date, supplier_id, note)
  ON purchase_orders TO pos_app;

CREATE FUNCTION protect_purchase_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changing CONSTANT text[] := '{status,version}';
BEGIN
  IF OLD.status = 'draft' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF NEW.status IN ('draft', 'approved', 'cancelled') THEN RETURN NEW; END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    -- Receipts move an order between approved, partial and closed, and reversing them moves it back.
    IF to_jsonb(NEW) - changing = to_jsonb(OLD) - changing
       AND OLD.status <> 'cancelled'
       AND (NEW.status IN ('approved', 'partial', 'closed')
            OR (OLD.status = 'approved' AND NEW.status = 'cancelled')) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'A purchase order that is % cannot be changed like this', OLD.status
    USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER approved BEFORE UPDATE OR DELETE ON purchase_orders
  FOR EACH ROW EXECUTE FUNCTION protect_purchase_order();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON purchase_orders
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE po_lines (
  id         uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid          NOT NULL REFERENCES tenants (id),
  created_at timestamptz   NOT NULL DEFAULT now(),
  created_by uuid          NOT NULL,
  parent_id  uuid          NOT NULL,
  line_no    integer       NOT NULL CHECK (line_no > 0),
  item_id    uuid          NOT NULL,
  qty        numeric(19,4) NOT NULL CHECK (qty > 0 AND qty <> 'NaN'),
  -- Per unit, without tax that can be claimed back.
  price      numeric(19,4) NOT NULL CHECK (price >= 0 AND price <> 'NaN'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, parent_id, line_no),
  UNIQUE (tenant_id, parent_id, item_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES purchase_orders (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id)
);
CREATE INDEX ON po_lines (tenant_id, item_id);
SELECT protect_tenant_table('po_lines');
GRANT SELECT, INSERT, DELETE ON po_lines TO pos_app;
CREATE TRIGGER draft_only BEFORE INSERT OR UPDATE OR DELETE ON po_lines
  FOR EACH ROW EXECUTE FUNCTION protect_document_line('purchase_orders');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON po_lines
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE goods_receipts (
  id             uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id      uuid        NOT NULL REFERENCES tenants (id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid        NOT NULL,
  version        integer     NOT NULL DEFAULT 1,
  -- Given when posted, so an abandoned draft leaves no gap.
  number         text,
  status         text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed')),
  -- The day it was drafted, then the day it was posted, because stock cannot be backdated.
  doc_date       date        NOT NULL,
  posted_at      timestamptz,
  reverses_id    uuid,
  reversed_by_id uuid,
  -- Null for goods that were not ordered.
  po_id          uuid,
  supplier_id    uuid        NOT NULL,
  warehouse_id   uuid        NOT NULL,
  note           text        CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, reverses_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES goods_receipts (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by_id) REFERENCES goods_receipts (tenant_id, id),
  FOREIGN KEY (tenant_id, po_id) REFERENCES purchase_orders (tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  CHECK ((status = 'draft') = (number IS NULL)),
  CHECK ((status = 'draft') = (posted_at IS NULL)),
  CHECK ((status = 'reversed') = (reversed_by_id IS NOT NULL)),
  -- A reversal is posted at once and cannot itself be reversed.
  CHECK (reverses_id IS NULL OR status = 'posted')
);
CREATE INDEX ON goods_receipts (tenant_id, doc_date);
CREATE INDEX ON goods_receipts (tenant_id, po_id);
CREATE INDEX ON goods_receipts (tenant_id, supplier_id);
CREATE INDEX ON goods_receipts (tenant_id, warehouse_id);
SELECT protect_tenant_table('goods_receipts');
GRANT SELECT, INSERT, UPDATE (version, number, status, doc_date, posted_at, reversed_by_id,
  po_id, supplier_id, warehouse_id, note) ON goods_receipts TO pos_app;
CREATE TRIGGER posted BEFORE UPDATE OR DELETE ON goods_receipts
  FOR EACH ROW EXECUTE FUNCTION protect_document();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON goods_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE receipt_lines (
  id         uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid          NOT NULL REFERENCES tenants (id),
  created_at timestamptz   NOT NULL DEFAULT now(),
  created_by uuid          NOT NULL,
  parent_id  uuid          NOT NULL,
  line_no    integer       NOT NULL CHECK (line_no > 0),
  po_line_id uuid,
  item_id    uuid          NOT NULL,
  qty        numeric(19,4) NOT NULL CHECK (qty > 0 AND qty <> 'NaN'),
  -- Per unit. The value of the line is qty times cost, rounded, as in its stock movement.
  cost       numeric(19,4) NOT NULL CHECK (cost >= 0 AND cost <> 'NaN'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, parent_id, line_no),
  UNIQUE (tenant_id, parent_id, item_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES goods_receipts (tenant_id, id),
  FOREIGN KEY (tenant_id, po_line_id) REFERENCES po_lines (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id)
);
CREATE INDEX ON receipt_lines (tenant_id, po_line_id);
CREATE INDEX ON receipt_lines (tenant_id, item_id);
SELECT protect_tenant_table('receipt_lines');
GRANT SELECT, INSERT, DELETE ON receipt_lines TO pos_app;
CREATE TRIGGER draft_only BEFORE INSERT OR UPDATE OR DELETE ON receipt_lines
  FOR EACH ROW EXECUTE FUNCTION protect_document_line('goods_receipts');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON receipt_lines
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
