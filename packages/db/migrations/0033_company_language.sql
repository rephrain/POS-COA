-- For emails, receipts and the names that a new company starts with. Nothing that exists is renamed.
ALTER TABLE tenants
  ADD COLUMN language text NOT NULL DEFAULT 'id' CHECK (language IN ('id', 'en'));
