-- A payout of card, e-wallet or QR payments that arrived at the bank, less the fee.
CREATE TABLE settlements (
  id              uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id       uuid          NOT NULL REFERENCES tenants (id),
  created_at      timestamptz   NOT NULL DEFAULT now(),
  created_by      uuid          NOT NULL,
  version         integer       NOT NULL DEFAULT 1,
  number          text,
  -- Posted by the request that creates it, so a draft is never left behind.
  status          text          NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed')),
  doc_date        date          NOT NULL,
  posted_at       timestamptz,
  reverses_id     uuid,
  reversed_by_id  uuid,
  method_id       uuid          NOT NULL,
  bank_account_id uuid          NOT NULL,
  gross           numeric(19,4) NOT NULL CHECK (gross > 0 AND gross <> 'NaN'),
  fee             numeric(19,4) NOT NULL CHECK (fee >= 0 AND fee <> 'NaN'),
  net             numeric(19,4) NOT NULL CHECK (net >= 0 AND net <> 'NaN'),
  note            text          CHECK (note <> ''),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, reverses_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES settlements (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by_id) REFERENCES settlements (tenant_id, id),
  FOREIGN KEY (tenant_id, method_id) REFERENCES payment_methods (tenant_id, id),
  FOREIGN KEY (tenant_id, bank_account_id) REFERENCES accounts (tenant_id, id),
  CONSTRAINT settlements_net CHECK (net = gross - fee),
  CHECK ((status = 'draft') = (number IS NULL)),
  CHECK ((status = 'draft') = (posted_at IS NULL)),
  CHECK ((status = 'reversed') = (reversed_by_id IS NOT NULL)),
  -- A reversal is posted at once and cannot itself be reversed.
  CHECK (reverses_id IS NULL OR status = 'posted')
);
CREATE INDEX ON settlements (tenant_id, doc_date);
CREATE INDEX ON settlements (tenant_id, method_id);
CREATE INDEX ON settlements (tenant_id, bank_account_id);
SELECT protect_tenant_table('settlements');
GRANT SELECT, INSERT, UPDATE (version, number, status, posted_at, reversed_by_id) ON settlements TO pos_app;
CREATE TRIGGER posted BEFORE UPDATE OR DELETE ON settlements
  FOR EACH ROW EXECUTE FUNCTION protect_document();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON settlements
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- The payout that paid this out. The new foreign key reads both tables, which forced RLS would
-- refuse without a tenant.
ALTER TABLE settlements NO FORCE ROW LEVEL SECURITY;
ALTER TABLE sale_payments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE sale_payments ADD COLUMN settlement_id uuid,
  ADD FOREIGN KEY (tenant_id, settlement_id) REFERENCES settlements (tenant_id, id);
CREATE INDEX ON sale_payments (tenant_id, settlement_id);
ALTER TABLE sale_payments FORCE ROW LEVEL SECURITY;
ALTER TABLE settlements FORCE ROW LEVEL SECURITY;
GRANT UPDATE (settlement_id) ON sale_payments TO pos_app;
-- It is set after the sale was posted. Everything else on a posted payment stays fixed.
DROP TRIGGER draft_only ON sale_payments;
CREATE TRIGGER draft_only BEFORE INSERT OR DELETE ON sale_payments
  FOR EACH ROW EXECUTE FUNCTION protect_document_line('sales');
CREATE TRIGGER draft_only_change BEFORE UPDATE ON sale_payments
  FOR EACH ROW WHEN (to_jsonb(OLD) - 'settlement_id' IS DISTINCT FROM to_jsonb(NEW) - 'settlement_id')
  EXECUTE FUNCTION protect_document_line('sales');

-- Which entries of a bank account were on a statement. It posts nothing.
CREATE TABLE bank_reconciliations (
  id                uuid          PRIMARY KEY DEFAULT uuidv7(),
  tenant_id         uuid          NOT NULL REFERENCES tenants (id),
  created_at        timestamptz   NOT NULL DEFAULT now(),
  created_by        uuid          NOT NULL,
  account_id        uuid          NOT NULL,
  statement_date    date          NOT NULL,
  statement_balance numeric(19,4) NOT NULL CHECK (statement_balance <> 'NaN'),
  -- Undone to correct a mistake. Its entries can then be reconciled again.
  undone_at         timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id)
);
CREATE INDEX ON bank_reconciliations (tenant_id, account_id);
SELECT protect_tenant_table('bank_reconciliations');
GRANT SELECT, INSERT, UPDATE (undone_at) ON bank_reconciliations TO pos_app;

CREATE TABLE reconciliation_lines (
  id              uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id       uuid        NOT NULL REFERENCES tenants (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid        NOT NULL,
  parent_id       uuid        NOT NULL,
  journal_line_id uuid        NOT NULL,
  undone          boolean     NOT NULL DEFAULT false,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES bank_reconciliations (tenant_id, id),
  FOREIGN KEY (tenant_id, journal_line_id) REFERENCES journal_lines (tenant_id, id)
);
CREATE INDEX ON reconciliation_lines (tenant_id, parent_id);
-- An entry is on one statement only.
CREATE UNIQUE INDEX reconciliation_lines_once ON reconciliation_lines (tenant_id, journal_line_id) WHERE NOT undone;
SELECT protect_tenant_table('reconciliation_lines');
GRANT SELECT, INSERT, UPDATE (undone) ON reconciliation_lines TO pos_app;

CREATE FUNCTION protect_reconciliation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(OLD) ->> TG_ARGV[0]) IS NOT DISTINCT FROM TG_ARGV[1]
       AND to_jsonb(NEW) - TG_ARGV[0] = to_jsonb(OLD) - TG_ARGV[0] THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'A reconciliation can only be undone, once' USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER fixed BEFORE UPDATE OR DELETE ON bank_reconciliations
  FOR EACH ROW EXECUTE FUNCTION protect_reconciliation('undone_at');
CREATE TRIGGER fixed BEFORE UPDATE OR DELETE ON reconciliation_lines
  FOR EACH ROW EXECUTE FUNCTION protect_reconciliation('undone', 'false');
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON bank_reconciliations
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON reconciliation_lines
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
