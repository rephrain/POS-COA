-- For every document table: a posted document can only become reversed, and only drafts can go.
CREATE FUNCTION protect_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changing CONSTANT text[] := '{status,reversed_by_id,version}';
BEGIN
  IF OLD.status = 'draft' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'posted' AND NEW.status = 'reversed'
       AND to_jsonb(NEW) - changing = to_jsonb(OLD) - changing THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'Posted documents in % cannot be changed. Reverse them instead', TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END $$;

-- Later kinds (supplier refund, bad debt) and their supplier_id and sale_id come with those tables.
CREATE TABLE money_entries (
  id              uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id       uuid          NOT NULL REFERENCES tenants (id),
  created_at      timestamptz   NOT NULL DEFAULT now(),
  created_by      uuid          NOT NULL,
  version         integer       NOT NULL DEFAULT 1,
  -- Given when posted, so an abandoned draft leaves no gap.
  number          text,
  status          text          NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed')),
  doc_date        date          NOT NULL,
  posted_at       timestamptz,
  reverses_id     uuid,
  reversed_by_id  uuid,
  kind            text          NOT NULL,
  from_account_id uuid,
  to_account_id   uuid,
  amount          numeric(19,4) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'),
  note            text          CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, reverses_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES money_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by_id) REFERENCES money_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, from_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, to_account_id) REFERENCES accounts (tenant_id, id),
  CHECK ((status = 'draft') = (number IS NULL)),
  CHECK ((status = 'draft') = (posted_at IS NULL)),
  CHECK ((status = 'reversed') = (reversed_by_id IS NOT NULL)),
  -- A reversal is posted at once and cannot itself be reversed.
  CHECK (reverses_id IS NULL OR status = 'posted'),
  CONSTRAINT money_entries_accounts CHECK (CASE kind
    WHEN 'expense' THEN from_account_id IS NOT NULL AND to_account_id IS NOT NULL
    WHEN 'cash_transfer' THEN coalesce(from_account_id <> to_account_id, false)
    WHEN 'capital' THEN from_account_id IS NULL AND to_account_id IS NOT NULL
    WHEN 'drawings' THEN from_account_id IS NOT NULL AND to_account_id IS NULL
    ELSE false
  END)
);
CREATE INDEX ON money_entries (tenant_id, doc_date);
CREATE INDEX ON money_entries (tenant_id, from_account_id);
CREATE INDEX ON money_entries (tenant_id, to_account_id);
SELECT protect_tenant_table('money_entries');
GRANT SELECT, INSERT, UPDATE (version, number, status, doc_date, posted_at, reversed_by_id, kind,
  from_account_id, to_account_id, amount, note) ON money_entries TO pos_app;
CREATE TRIGGER posted BEFORE UPDATE OR DELETE ON money_entries
  FOR EACH ROW EXECUTE FUNCTION protect_document();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON money_entries
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
