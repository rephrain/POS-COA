-- Foreign keys to tenants and users are added when those tables are created (T05).
CREATE TABLE idempotency_keys (
  id           uuid        NOT NULL DEFAULT uuidv7() PRIMARY KEY,
  tenant_id    uuid        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid        NOT NULL,
  key          text        NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  request_hash text        NOT NULL,
  response     jsonb,
  expires_at   timestamptz NOT NULL,
  UNIQUE (tenant_id, key)
);

ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON idempotency_keys
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
