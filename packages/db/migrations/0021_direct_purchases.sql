-- A purchase that is paid at once, and services or other things that are not kept in stock.
-- A new foreign key reads both tables, which forced RLS would refuse without a tenant.
ALTER TABLE supplier_bills NO FORCE ROW LEVEL SECURITY;
ALTER TABLE bill_lines NO FORCE ROW LEVEL SECURITY;
ALTER TABLE payment_methods NO FORCE ROW LEVEL SECURITY;
ALTER TABLE warehouses NO FORCE ROW LEVEL SECURITY;
ALTER TABLE accounts NO FORCE ROW LEVEL SECURITY;

ALTER TABLE supplier_bills
  ADD COLUMN method_id uuid,
  ADD COLUMN warehouse_id uuid,
  ADD FOREIGN KEY (tenant_id, method_id) REFERENCES payment_methods (tenant_id, id),
  ADD FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  ADD CONSTRAINT supplier_bills_warehouse CHECK (warehouse_id IS NULL OR method_id IS NOT NULL);
COMMENT ON COLUMN supplier_bills.method_id IS 'How it was paid at once. Null for a bill that is paid later';
COMMENT ON COLUMN supplier_bills.warehouse_id IS 'Where goods paid at once arrive. Other goods have a receipt';
CREATE INDEX ON supplier_bills (tenant_id, method_id);
CREATE INDEX ON supplier_bills (tenant_id, warehouse_id);
GRANT UPDATE (method_id, warehouse_id) ON supplier_bills TO pos_app;

ALTER TABLE bill_lines
  ALTER COLUMN receipt_line_id DROP NOT NULL,
  ADD COLUMN account_id uuid,
  ADD FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id),
  ADD CONSTRAINT bill_lines_account CHECK (account_id IS NULL OR receipt_line_id IS NULL);
COMMENT ON COLUMN bill_lines.account_id IS 'The expense account of a service. Null for Operating Expenses';
CREATE INDEX ON bill_lines (tenant_id, account_id);

ALTER TABLE accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE warehouses FORCE ROW LEVEL SECURITY;
ALTER TABLE payment_methods FORCE ROW LEVEL SECURITY;
ALTER TABLE bill_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE supplier_bills FORCE ROW LEVEL SECURITY;
