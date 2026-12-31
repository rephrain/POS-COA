-- One cashier with one cash drawer at one register, from opening until the cash is counted.
CREATE TABLE cash_shifts (
  id            uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id     uuid          NOT NULL REFERENCES tenants (id),
  created_at    timestamptz   NOT NULL DEFAULT now(),
  created_by    uuid          NOT NULL,
  version       integer       NOT NULL DEFAULT 1,
  register_id   uuid          NOT NULL,
  user_id       uuid          NOT NULL,
  -- The cash payment method of the drawer. Its account takes a difference.
  method_id     uuid          NOT NULL,
  opened_at     timestamptz   NOT NULL DEFAULT now(),
  closed_at     timestamptz,
  opening_cash  numeric(19,4) NOT NULL CHECK (opening_cash >= 0 AND opening_cash <> 'NaN'),
  counted_cash  numeric(19,4) CHECK (counted_cash >= 0 AND counted_cash <> 'NaN'),
  -- What should have been there, worked out when the shift is closed.
  expected_cash numeric(19,4) CHECK (expected_cash <> 'NaN'),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, register_id) REFERENCES registers (tenant_id, id),
  FOREIGN KEY (tenant_id, method_id) REFERENCES payment_methods (tenant_id, id),
  CHECK ((closed_at IS NULL) = (counted_cash IS NULL)),
  CHECK ((closed_at IS NULL) = (expected_cash IS NULL))
);
CREATE UNIQUE INDEX cash_shifts_open_register ON cash_shifts (tenant_id, register_id) WHERE closed_at IS NULL;
CREATE UNIQUE INDEX cash_shifts_open_user ON cash_shifts (tenant_id, user_id) WHERE closed_at IS NULL;
CREATE INDEX ON cash_shifts (tenant_id, register_id);
CREATE INDEX ON cash_shifts (tenant_id, user_id);
SELECT protect_tenant_table('cash_shifts');
GRANT SELECT, INSERT, UPDATE (version, closed_at, counted_cash, expected_cash) ON cash_shifts TO pos_app;

CREATE FUNCTION protect_cash_shift() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.closed_at IS NULL THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'A closed shift cannot be changed, and no shift can be deleted'
    USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER closed BEFORE UPDATE OR DELETE ON cash_shifts
  FOR EACH ROW EXECUTE FUNCTION protect_cash_shift();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON cash_shifts
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- Empty for sales outside a shift, such as opening invoices. The new foreign key reads both
-- tables, which forced RLS would refuse without a tenant.
ALTER TABLE cash_shifts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE sales NO FORCE ROW LEVEL SECURITY;
ALTER TABLE sales ADD COLUMN shift_id uuid,
  ADD FOREIGN KEY (tenant_id, shift_id) REFERENCES cash_shifts (tenant_id, id);
CREATE INDEX ON sales (tenant_id, shift_id);
ALTER TABLE sales FORCE ROW LEVEL SECURITY;
ALTER TABLE cash_shifts FORCE ROW LEVEL SECURITY;
