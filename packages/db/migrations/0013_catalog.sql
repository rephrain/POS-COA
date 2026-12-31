CREATE TABLE units (
  id         uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid        NOT NULL REFERENCES tenants (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid        NOT NULL,
  active     boolean     NOT NULL DEFAULT true,
  version    integer     NOT NULL DEFAULT 1,
  name       text        NOT NULL CHECK (name <> ''),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX units_name ON units (tenant_id, lower(name));
SELECT protect_tenant_table('units');
GRANT SELECT, INSERT, UPDATE (name, active, version) ON units TO pos_app;

CREATE TABLE categories (
  id         uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid        NOT NULL REFERENCES tenants (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid        NOT NULL,
  active     boolean     NOT NULL DEFAULT true,
  version    integer     NOT NULL DEFAULT 1,
  name       text        NOT NULL CHECK (name <> ''),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX categories_name ON categories (tenant_id, lower(name));
SELECT protect_tenant_table('categories');
GRANT SELECT, INSERT, UPDATE (name, active, version) ON categories TO pos_app;

CREATE TABLE warehouses (
  id         uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid        NOT NULL REFERENCES tenants (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid        NOT NULL,
  active     boolean     NOT NULL DEFAULT true,
  version    integer     NOT NULL DEFAULT 1,
  name       text        NOT NULL CHECK (name <> ''),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX warehouses_name ON warehouses (tenant_id, lower(name));
SELECT protect_tenant_table('warehouses');
GRANT SELECT, INSERT, UPDATE (name, active, version) ON warehouses TO pos_app;

-- Sales at a register take stock from its warehouse.
CREATE TABLE registers (
  id           uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id    uuid        NOT NULL REFERENCES tenants (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid        NOT NULL,
  active       boolean     NOT NULL DEFAULT true,
  version      integer     NOT NULL DEFAULT 1,
  name         text        NOT NULL CHECK (name <> ''),
  warehouse_id uuid        NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id)
);
CREATE UNIQUE INDEX registers_name ON registers (tenant_id, lower(name));
CREATE INDEX ON registers (tenant_id, warehouse_id);
SELECT protect_tenant_table('registers');
GRANT SELECT, INSERT, UPDATE (name, active, version, warehouse_id) ON registers TO pos_app;

-- The kind cannot be edited, because past documents and stock were posted by it.
-- preferred_supplier_id comes with the suppliers table.
CREATE TABLE items (
  id            uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id     uuid          NOT NULL REFERENCES tenants (id),
  created_at    timestamptz   NOT NULL DEFAULT now(),
  created_by    uuid          NOT NULL,
  active        boolean       NOT NULL DEFAULT true,
  version       integer       NOT NULL DEFAULT 1,
  name          text          NOT NULL CHECK (name <> ''),
  sku           text          NOT NULL CHECK (sku ~ '^[!-~]{1,40}$'),
  barcode       text          CHECK (barcode ~ '^[!-~]{1,64}$'),
  kind          text          NOT NULL CHECK (kind IN ('stock', 'service', 'non_stock')),
  unit_id       uuid,
  category_id   uuid,
  price         numeric(19,4) NOT NULL CHECK (price >= 0 AND price <> 'NaN'),
  tax_code_id   uuid          NOT NULL,
  reorder_point numeric(19,4) CHECK (reorder_point >= 0 AND reorder_point <> 'NaN'),
  reorder_qty   numeric(19,4) CHECK (reorder_qty > 0 AND reorder_qty <> 'NaN'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, barcode),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, unit_id) REFERENCES units (tenant_id, id),
  FOREIGN KEY (tenant_id, category_id) REFERENCES categories (tenant_id, id),
  FOREIGN KEY (tenant_id, tax_code_id) REFERENCES tax_codes (tenant_id, id),
  CONSTRAINT items_reorder CHECK (kind = 'stock' OR (reorder_point IS NULL AND reorder_qty IS NULL))
);
COMMENT ON COLUMN items.price IS 'Includes tax if the tax code is inclusive';
CREATE UNIQUE INDEX items_sku ON items (tenant_id, lower(sku));
CREATE INDEX ON items (tenant_id, unit_id);
CREATE INDEX ON items (tenant_id, category_id);
CREATE INDEX ON items (tenant_id, tax_code_id);
SELECT protect_tenant_table('items');
GRANT SELECT, INSERT, UPDATE (name, active, version, sku, barcode, unit_id, category_id, price,
  tax_code_id, reorder_point, reorder_qty) ON items TO pos_app;

-- Companies that already exist get what signup now creates.
DO $$
DECLARE
  company record;
  author uuid;
  main uuid;
BEGIN
  FOR company IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', company.id::text, true);
    SELECT created_by INTO author FROM account_roles WHERE role = 'CASH';
    CONTINUE WHEN author IS NULL;
    INSERT INTO warehouses (tenant_id, created_by, name)
    VALUES (company.id, author, 'Main warehouse') RETURNING id INTO main;
    INSERT INTO registers (tenant_id, created_by, name, warehouse_id)
    VALUES (company.id, author, 'Register 1', main);
  END LOOP;
END $$;
