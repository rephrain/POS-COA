-- Every change of stock. The balance of an item in a warehouse is the sum of its movements.
CREATE TABLE stock_movements (
  id             uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id      uuid          NOT NULL REFERENCES tenants (id),
  created_at     timestamptz   NOT NULL DEFAULT now(),
  created_by     uuid          NOT NULL,
  movement_date  date          NOT NULL,
  item_id        uuid          NOT NULL,
  warehouse_id   uuid          NOT NULL,
  qty            numeric(19,4) NOT NULL,
  value          numeric(19,4) NOT NULL,
  source_type    text          NOT NULL CHECK (source_type <> ''),
  source_line_id uuid          NOT NULL,
  UNIQUE (tenant_id, id),
  -- A document line moves stock once per warehouse. A transfer has two warehouses.
  CONSTRAINT stock_movements_source UNIQUE (tenant_id, source_type, source_line_id, warehouse_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  -- Quantity and value never go opposite ways. PostgreSQL sorts NaN above every number.
  CONSTRAINT stock_movements_direction CHECK (
    qty <> 'NaN' AND value <> 'NaN' AND (qty <> 0 OR value <> 0)
    AND NOT (qty > 0 AND value < 0) AND NOT (qty < 0 AND value > 0)
  )
);
COMMENT ON COLUMN stock_movements.qty IS 'Zero when only the value changes, such as a price difference';
CREATE INDEX ON stock_movements (tenant_id, item_id, warehouse_id, id);
CREATE INDEX ON stock_movements (tenant_id, warehouse_id);
SELECT protect_tenant_table('stock_movements');
-- Column by column, so created_at always comes from the database.
GRANT SELECT ON stock_movements TO pos_app;
GRANT INSERT (id, tenant_id, created_by, movement_date, item_id, warehouse_id, qty, value,
              source_type, source_line_id) ON stock_movements TO pos_app;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON stock_movements
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE stock_balances (
  id           uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id    uuid          NOT NULL REFERENCES tenants (id),
  created_at   timestamptz   NOT NULL DEFAULT now(),
  created_by   uuid          NOT NULL,
  item_id      uuid          NOT NULL,
  warehouse_id uuid          NOT NULL,
  quantity     numeric(19,4) NOT NULL DEFAULT 0,
  total_value  numeric(19,4) NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, item_id, warehouse_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  CONSTRAINT stock_balances_not_negative CHECK (
    quantity >= 0 AND total_value >= 0 AND quantity <> 'NaN' AND total_value <> 'NaN'
  ),
  CONSTRAINT stock_balances_no_residue CHECK (quantity > 0 OR total_value = 0)
);
CREATE INDEX ON stock_balances (tenant_id, warehouse_id);
SELECT protect_tenant_table('stock_balances');
GRANT SELECT, INSERT, UPDATE (quantity, total_value) ON stock_balances TO pos_app;
