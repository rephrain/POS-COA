-- For the lines of every document table, which is the argument. Lines change only in a draft.
CREATE FUNCTION protect_document_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  line record;
  parent_status text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.parent_id <> OLD.parent_id THEN
    RAISE EXCEPTION 'Lines cannot move to another document' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN line := OLD; ELSE line := NEW; END IF;
  -- The lock keeps the document a draft until this change is saved.
  EXECUTE format('SELECT status FROM public.%I WHERE tenant_id = $1 AND id = $2 FOR SHARE', TG_ARGV[0])
    INTO parent_status USING line.tenant_id, line.parent_id;
  IF parent_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'Lines of posted documents in % cannot be changed', TG_ARGV[0]
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN line;
END $$;

CREATE TABLE stock_counts (
  id                uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id         uuid        NOT NULL REFERENCES tenants (id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid        NOT NULL,
  version           integer     NOT NULL DEFAULT 1,
  -- Given when posted, so an abandoned draft leaves no gap.
  number            text,
  status            text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed')),
  -- The day it was drafted, then the day it was posted, because stock cannot be backdated.
  doc_date          date        NOT NULL,
  posted_at         timestamptz,
  reverses_id       uuid,
  reversed_by_id    uuid,
  warehouse_id      uuid        NOT NULL,
  note              text        CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, reverses_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES stock_counts (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by_id) REFERENCES stock_counts (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  CHECK ((status = 'draft') = (number IS NULL)),
  CHECK ((status = 'draft') = (posted_at IS NULL)),
  CHECK ((status = 'reversed') = (reversed_by_id IS NOT NULL)),
  -- A reversal is posted at once and cannot itself be reversed.
  CHECK (reverses_id IS NULL OR status = 'posted')
);
CREATE INDEX ON stock_counts (tenant_id, doc_date);
CREATE INDEX ON stock_counts (tenant_id, warehouse_id);
SELECT protect_tenant_table('stock_counts');
GRANT SELECT, INSERT, UPDATE (version, number, status, doc_date, posted_at, reversed_by_id,
  warehouse_id, note) ON stock_counts TO pos_app;
CREATE TRIGGER posted BEFORE UPDATE OR DELETE ON stock_counts
  FOR EACH ROW EXECUTE FUNCTION protect_document();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON stock_counts
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE stock_count_lines (
  id          uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid          NOT NULL REFERENCES tenants (id),
  created_at  timestamptz   NOT NULL DEFAULT now(),
  created_by  uuid          NOT NULL,
  parent_id   uuid          NOT NULL,
  line_no     integer       NOT NULL CHECK (line_no > 0),
  item_id     uuid          NOT NULL,
  -- The stock when the line was counted. Posting applies the difference, so sales since then stay.
  expected_qty numeric(19,4) NOT NULL CHECK (expected_qty >= 0 AND expected_qty <> 'NaN'),
  counted_qty numeric(19,4) NOT NULL CHECK (counted_qty >= 0 AND counted_qty <> 'NaN'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, parent_id, line_no),
  UNIQUE (tenant_id, parent_id, item_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES stock_counts (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id)
);
CREATE INDEX ON stock_count_lines (tenant_id, item_id);
SELECT protect_tenant_table('stock_count_lines');
GRANT SELECT, INSERT, DELETE ON stock_count_lines TO pos_app;
CREATE TRIGGER draft_only BEFORE INSERT OR UPDATE OR DELETE ON stock_count_lines
  FOR EACH ROW EXECUTE FUNCTION protect_document_line('stock_counts');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON stock_count_lines
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE transfers (
  id                uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id         uuid        NOT NULL REFERENCES tenants (id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid        NOT NULL,
  version           integer     NOT NULL DEFAULT 1,
  -- Given when posted, so an abandoned draft leaves no gap.
  number            text,
  status            text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed')),
  -- The day it was drafted, then the day it was posted, because stock cannot be backdated.
  doc_date          date        NOT NULL,
  posted_at         timestamptz,
  reverses_id       uuid,
  reversed_by_id    uuid,
  from_warehouse_id uuid        NOT NULL,
  to_warehouse_id   uuid        NOT NULL,
  note              text        CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, reverses_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES transfers (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by_id) REFERENCES transfers (tenant_id, id),
  FOREIGN KEY (tenant_id, from_warehouse_id) REFERENCES warehouses (tenant_id, id),
  FOREIGN KEY (tenant_id, to_warehouse_id) REFERENCES warehouses (tenant_id, id),
  CHECK (from_warehouse_id <> to_warehouse_id),
  CHECK ((status = 'draft') = (number IS NULL)),
  CHECK ((status = 'draft') = (posted_at IS NULL)),
  CHECK ((status = 'reversed') = (reversed_by_id IS NOT NULL)),
  -- A reversal is posted at once and cannot itself be reversed.
  CHECK (reverses_id IS NULL OR status = 'posted')
);
CREATE INDEX ON transfers (tenant_id, doc_date);
CREATE INDEX ON transfers (tenant_id, from_warehouse_id);
CREATE INDEX ON transfers (tenant_id, to_warehouse_id);
SELECT protect_tenant_table('transfers');
GRANT SELECT, INSERT, UPDATE (version, number, status, doc_date, posted_at, reversed_by_id,
  from_warehouse_id, to_warehouse_id, note) ON transfers TO pos_app;
CREATE TRIGGER posted BEFORE UPDATE OR DELETE ON transfers
  FOR EACH ROW EXECUTE FUNCTION protect_document();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON transfers
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE TABLE transfer_lines (
  id          uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid          NOT NULL REFERENCES tenants (id),
  created_at  timestamptz   NOT NULL DEFAULT now(),
  created_by  uuid          NOT NULL,
  parent_id   uuid          NOT NULL,
  line_no     integer       NOT NULL CHECK (line_no > 0),
  item_id     uuid          NOT NULL,
  qty         numeric(19,4) NOT NULL CHECK (qty > 0 AND qty <> 'NaN'),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, parent_id, line_no),
  UNIQUE (tenant_id, parent_id, item_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES transfers (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES items (tenant_id, id)
);
CREATE INDEX ON transfer_lines (tenant_id, item_id);
SELECT protect_tenant_table('transfer_lines');
GRANT SELECT, INSERT, DELETE ON transfer_lines TO pos_app;
CREATE TRIGGER draft_only BEFORE INSERT OR UPDATE OR DELETE ON transfer_lines
  FOR EACH ROW EXECUTE FUNCTION protect_document_line('transfers');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON transfer_lines
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
