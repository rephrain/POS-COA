-- Lets an exclusion constraint combine a tenant with a date range.
CREATE EXTENSION btree_gist;

CREATE TABLE periods (
  id         uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid        NOT NULL REFERENCES tenants (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid        NOT NULL,
  version    integer     NOT NULL DEFAULT 1,
  starts_on  date        NOT NULL,
  ends_on    date        NOT NULL,
  status     text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  CHECK (starts_on <= ends_on),
  CONSTRAINT periods_overlap
    EXCLUDE USING gist (tenant_id WITH =, daterange(starts_on, ends_on, '[]') WITH &&)
);
SELECT protect_tenant_table('periods');
GRANT SELECT, INSERT, UPDATE (status, version) ON periods TO pos_app;

CREATE TABLE number_sequences (
  id         uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid        NOT NULL REFERENCES tenants (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid        NOT NULL,
  -- The prefix of the number, such as INV.
  doc_type   text        NOT NULL CHECK (doc_type ~ '^[A-Z]{2,5}$'),
  year       integer     NOT NULL CHECK (year BETWEEN 2000 AND 9999),
  next_value bigint      NOT NULL CHECK (next_value > 0),
  UNIQUE (tenant_id, doc_type, year),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
SELECT protect_tenant_table('number_sequences');
GRANT SELECT, INSERT, UPDATE (next_value) ON number_sequences TO pos_app;

CREATE TABLE journal_entries (
  id           uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id    uuid        NOT NULL REFERENCES tenants (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid        NOT NULL,
  -- The transaction that posted the entry. Lines can be added only in that transaction.
  posted_in    xid8        NOT NULL DEFAULT pg_current_xact_id(),
  entry_date   date        NOT NULL,
  period_id    uuid        NOT NULL,
  source_type  text        NOT NULL CHECK (source_type <> ''),
  source_id    uuid        NOT NULL,
  rule_version integer     NOT NULL CHECK (rule_version > 0),
  is_closing   boolean     NOT NULL DEFAULT false,
  memo         text,
  UNIQUE (tenant_id, id),
  -- One entry per source. The rule version is left out on purpose: with it, a source could be
  -- posted a second time after the rules change.
  CONSTRAINT journal_entries_source UNIQUE (tenant_id, source_type, source_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, period_id) REFERENCES periods (tenant_id, id)
);
CREATE INDEX ON journal_entries (tenant_id, entry_date);
CREATE INDEX ON journal_entries (tenant_id, period_id);
SELECT protect_tenant_table('journal_entries');
-- Column by column, so posted_in and created_at always come from the database.
GRANT SELECT ON journal_entries TO pos_app;
GRANT INSERT (id, tenant_id, created_by, entry_date, period_id, source_type, source_id,
              rule_version, is_closing, memo) ON journal_entries TO pos_app;

CREATE TABLE journal_lines (
  id         uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid          NOT NULL REFERENCES tenants (id),
  created_at timestamptz   NOT NULL DEFAULT now(),
  created_by uuid          NOT NULL,
  entry_id   uuid          NOT NULL,
  line_no    integer       NOT NULL CHECK (line_no > 0),
  account_id uuid          NOT NULL,
  debit      numeric(19,4) NOT NULL DEFAULT 0,
  credit     numeric(19,4) NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, entry_id, line_no),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id),
  -- Also rejects NaN, which PostgreSQL sorts above every number.
  CONSTRAINT journal_lines_one_side CHECK (
    (debit > 0 AND credit = 0 AND debit <> 'NaN') OR (credit > 0 AND debit = 0 AND credit <> 'NaN')
  )
);
CREATE INDEX ON journal_lines (tenant_id, account_id);
SELECT protect_tenant_table('journal_lines');
GRANT SELECT, INSERT ON journal_lines TO pos_app;

-- The functions name the schema of every table, so a temporary table cannot stand in for one.

-- Also for other append-only tables, such as stock movements.
CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Posted records in % cannot be changed. Reverse them instead', TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON journal_entries
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON journal_lines
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

CREATE FUNCTION check_entry_period() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  period public.periods;
BEGIN
  -- The lock makes closing the period wait for this transaction, and the other way round.
  SELECT * INTO period FROM public.periods
  WHERE tenant_id = NEW.tenant_id AND id = NEW.period_id FOR SHARE;
  IF period.status IS DISTINCT FROM 'open' THEN
    RAISE EXCEPTION 'The accounting period is closed' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.entry_date NOT BETWEEN period.starts_on AND period.ends_on THEN
    RAISE EXCEPTION 'The entry date is outside its accounting period'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER open_period BEFORE INSERT ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION check_entry_period();

CREATE FUNCTION check_line_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM public.journal_entries
    WHERE tenant_id = NEW.tenant_id AND id = NEW.entry_id AND posted_in = pg_current_xact_id()
  ) THEN
    RAISE EXCEPTION 'Lines cannot be added to a posted entry' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER same_transaction BEFORE INSERT ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION check_line_entry();

CREATE FUNCTION check_entry_balance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  entry uuid;
  lines bigint;
  debits numeric;
  credits numeric;
BEGIN
  IF TG_TABLE_NAME = 'journal_entries' THEN entry := NEW.id; ELSE entry := NEW.entry_id; END IF;
  SELECT count(*), sum(debit), sum(credit) INTO lines, debits, credits
  FROM public.journal_lines WHERE tenant_id = NEW.tenant_id AND entry_id = entry;
  IF lines < 2 OR debits <> credits THEN
    RAISE EXCEPTION 'Journal entry % does not balance: % lines, debit %, credit %',
      entry, lines, coalesce(debits, 0), coalesce(credits, 0) USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
-- Checked at commit, once all lines are in. The one on entries catches an entry without lines.
CREATE CONSTRAINT TRIGGER balanced AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_entry_balance();
CREATE CONSTRAINT TRIGGER balanced AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_entry_balance();
