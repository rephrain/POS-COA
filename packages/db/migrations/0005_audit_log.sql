CREATE TABLE audit_log (
  id         uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid        NOT NULL REFERENCES tenants (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  user_id    uuid        NOT NULL,
  created_by uuid        NOT NULL GENERATED ALWAYS AS (user_id) STORED,
  action     text        NOT NULL CHECK (action <> ''),
  entity     text        NOT NULL CHECK (entity <> ''),
  entity_id  uuid        NOT NULL,
  before     jsonb,
  after      jsonb,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX ON audit_log (tenant_id, entity, entity_id);

SELECT protect_tenant_table('audit_log');
-- No UPDATE or DELETE: the app can add history but never change it.
GRANT SELECT, INSERT ON audit_log TO pos_app;
