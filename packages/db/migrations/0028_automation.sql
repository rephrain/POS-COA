-- Work that the app does by itself is recorded under this user. Nobody can sign in as it: it is
-- disabled, and the address cannot receive email. It joins a company when it first works there.
INSERT INTO users (id, email, password_hash, status)
VALUES ('00000000-0000-7000-8000-000000000001', 'automatic@pos.invalid', '!', 'disabled');

ALTER TABLE tenants
  -- Days after its end that a month is closed by itself. Null means people close it.
  ADD COLUMN period_lock_days integer CHECK (period_lock_days BETWEEN 0 AND 366);

-- The days count again from here, so a month opened for a correction is not closed the same night.
ALTER TABLE periods ADD COLUMN reopened_on date;
GRANT UPDATE (reopened_on) ON periods TO pos_app;

-- What needs a person. The check that opened an alert also resolves it, once the cause is gone.
CREATE TABLE alerts (
  id          uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid        NOT NULL REFERENCES tenants (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid        NOT NULL,
  -- mismatch: the books disagree with themselves. job_failed: nightly work did not finish.
  -- reorder: an item is low, but cannot be ordered automatically.
  kind        text        NOT NULL CHECK (kind IN ('mismatch', 'job_failed', 'reorder')),
  -- The check, the job or the item.
  subject     text        NOT NULL CHECK (subject <> ''),
  message     text        NOT NULL CHECK (message <> ''),
  resolved_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX ON alerts (tenant_id, kind, subject) WHERE resolved_at IS NULL;
SELECT protect_tenant_table('alerts');
GRANT SELECT, INSERT, UPDATE (message, resolved_at) ON alerts TO pos_app;
