-- Suspending, exporting and deleting a company.

ALTER TABLE tenants
  ADD COLUMN suspended_at timestamptz,
  -- When an owner last downloaded all data of the company.
  ADD COLUMN exported_at  timestamptz;
UPDATE tenants SET suspended_at = now() WHERE status = 'suspended';
ALTER TABLE tenants ADD CHECK ((status = 'suspended') = (suspended_at IS NOT NULL));

-- Set here only, because a company can be deleted some time after it. The app cannot pretend that
-- a company was suspended earlier.
CREATE FUNCTION set_suspended_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status = OLD.status THEN
    NEW.suspended_at := OLD.suspended_at;
  ELSE
    NEW.suspended_at := CASE NEW.status WHEN 'suspended' THEN now() END;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER suspended_at BEFORE INSERT OR UPDATE ON tenants
  FOR EACH ROW EXECUTE FUNCTION set_suspended_at();

-- What platform administrators did. It outlives the company, so it has no foreign key to it. For
-- grant_admin and revoke_admin, which are done on the server, user_id is the person concerned.
CREATE TABLE platform_log (
  id          uuid        PRIMARY KEY DEFAULT uuidv7(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  user_id     uuid        NOT NULL REFERENCES users (id),
  action      text        NOT NULL CHECK (action IN ('suspend', 'resume', 'export', 'delete', 'grant_admin', 'revoke_admin')),
  tenant_id   uuid,
  tenant_name text,
  reason      text        CHECK (reason <> ''),
  CHECK (num_nonnulls(tenant_id, tenant_name) = CASE WHEN action LIKE '%_admin' THEN 0 ELSE 2 END)
);
GRANT SELECT, INSERT ON platform_log TO pos_app;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON platform_log
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON platform_log
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- True only for rows of the company that delete_tenant is deleting. That function runs as
-- pos_owner, so pos_app cannot get past the triggers by making the setting itself.
CREATE FUNCTION is_deleting(line jsonb) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT current_user = 'pos_owner'
     AND coalesce(line ->> 'tenant_id' = nullif(current_setting('app.deleting_tenant', true), ''), false)
$$;

-- As before, except for the first line of each.
CREATE OR REPLACE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND public.is_deleting(to_jsonb(OLD)) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Posted records in % cannot be changed. Reverse them instead', TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END $$;
CREATE OR REPLACE FUNCTION protect_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changing CONSTANT text[] := '{status,reversed_by_id,version}';
BEGIN
  IF TG_OP = 'DELETE' AND public.is_deleting(to_jsonb(OLD)) THEN RETURN OLD; END IF;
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
CREATE OR REPLACE FUNCTION protect_document_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  line record;
  parent_status text;
BEGIN
  IF TG_OP = 'DELETE' AND public.is_deleting(to_jsonb(OLD)) THEN RETURN OLD; END IF;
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
CREATE OR REPLACE FUNCTION protect_purchase_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changing CONSTANT text[] := '{status,version}';
BEGIN
  IF TG_OP = 'DELETE' AND public.is_deleting(to_jsonb(OLD)) THEN RETURN OLD; END IF;
  IF OLD.status = 'draft' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF NEW.status IN ('draft', 'approved', 'cancelled') THEN RETURN NEW; END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    -- Receipts move an order between approved, partial and closed, and reversing them moves it back.
    IF to_jsonb(NEW) - changing = to_jsonb(OLD) - changing
       AND OLD.status <> 'cancelled'
       AND (NEW.status IN ('approved', 'partial', 'closed')
            OR (OLD.status = 'approved' AND NEW.status = 'cancelled')) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'A purchase order that is % cannot be changed like this', OLD.status
    USING ERRCODE = 'restrict_violation';
END $$;
CREATE OR REPLACE FUNCTION protect_cash_shift() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND public.is_deleting(to_jsonb(OLD)) THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND OLD.closed_at IS NULL THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'A closed shift cannot be changed, and no shift can be deleted'
    USING ERRCODE = 'restrict_violation';
END $$;
CREATE OR REPLACE FUNCTION protect_reconciliation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND public.is_deleting(to_jsonb(OLD)) THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(OLD) ->> TG_ARGV[0]) IS NOT DISTINCT FROM TG_ARGV[1]
       AND to_jsonb(NEW) - TG_ARGV[0] = to_jsonb(OLD) - TG_ARGV[0] THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'A reconciliation can only be undone, once' USING ERRCODE = 'restrict_violation';
END $$;

-- How long a company is read-only before it can be deleted.
CREATE FUNCTION suspension_period() RETURNS interval LANGUAGE sql IMMUTABLE AS $$ SELECT interval '30 days' $$;

-- When a company may be deleted: that long after it was suspended and its owners could know that
-- they must download their data. Null if it is not suspended, or if that did not happen yet.
CREATE FUNCTION deletable_from(company tenants) RETURNS timestamptz
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT public.suspension_period() + CASE
    WHEN company.exported_at >= company.suspended_at THEN company.suspended_at
    ELSE (SELECT min(created_at) FROM public.platform_log
          WHERE tenant_id = company.id AND action = 'export' AND created_at >= company.suspended_at)
  END
$$;
CREATE INDEX ON platform_log (tenant_id);

-- Deleting a document checks that no other names it as its reversal. Without an index, that reads
-- the whole table for each document.
DO $$
DECLARE
  target regclass;
BEGIN
  FOR target IN SELECT attrelid FROM pg_attribute JOIN pg_class c ON c.oid = attrelid
    WHERE attname = 'reversed_by_id' AND c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace
  LOOP
    EXECUTE format('CREATE INDEX ON %s (tenant_id, reversed_by_id) WHERE reversed_by_id IS NOT NULL', target);
  END LOOP;
END $$;

-- Deletes everything of a company, for good. The only way to delete posted records.
CREATE FUNCTION delete_tenant(target uuid, admin uuid, why text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  company public.tenants;
  people  uuid[];
  parts   text;
BEGIN
  IF NOT EXISTS (SELECT FROM public.users WHERE id = admin AND is_platform_admin AND status = 'active') THEN
    RAISE EXCEPTION 'Only a platform administrator can delete a company' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Waits for work in progress, because every new row of the company holds this one.
  SELECT * INTO company FROM public.tenants WHERE id = target FOR UPDATE;
  IF coalesce(public.deletable_from(company) > now(), true) THEN
    RAISE EXCEPTION 'This company cannot be deleted yet' USING ERRCODE = 'restrict_violation';
  END IF;
  INSERT INTO public.platform_log (user_id, action, tenant_id, tenant_name, reason)
  VALUES (admin, 'delete', target, company.name, why);

  PERFORM set_config('app.tenant_id', target::text, true);
  PERFORM set_config('app.deleting_tenant', target::text, true);
  SELECT array_agg(DISTINCT user_id) INTO people FROM (
    SELECT user_id FROM public.memberships WHERE tenant_id = target
    UNION ALL SELECT user_id FROM public.user_tokens WHERE tenant_id = target) p;

  -- People who are also in another company stay signed in.
  UPDATE public.sessions SET tenant_id = NULL WHERE tenant_id = target;
  -- Every table with a tenant_id, also those added later. In one statement, because foreign keys
  -- are checked at its end, so the order does not matter.
  SELECT string_agg(format('d%s AS (DELETE FROM public.%I WHERE tenant_id = $1)', c.oid, c.relname), ', ')
  INTO parts
  FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname NOT IN ('platform_log', 'sessions');
  EXECUTE format('WITH %s SELECT', parts) USING target;
  DELETE FROM public.tenants WHERE id = target;

  -- People who were only here. Someone with another company, or a link to start one, stays.
  SELECT array_agg(u.id) INTO people FROM public.users u
  WHERE u.id = ANY (people) AND NOT u.is_platform_admin
    AND u.id <> '00000000-0000-7000-8000-000000000001'
    AND NOT EXISTS (SELECT FROM public.memberships m WHERE m.user_id = u.id)
    AND NOT EXISTS (SELECT FROM public.user_tokens t WHERE t.user_id = u.id AND t.revoked_at IS NULL
                      AND t.expires_at > now() AND t.purpose <> 'password_reset')
    AND NOT EXISTS (SELECT FROM public.platform_log l WHERE l.user_id = u.id);
  DELETE FROM public.sessions WHERE user_id = ANY (people);
  DELETE FROM public.user_tokens WHERE user_id = ANY (people);
  DELETE FROM public.users WHERE id = ANY (people);
  PERFORM set_config('app.tenant_id', '', true);
  PERFORM set_config('app.deleting_tenant', '', true);
END $$;
REVOKE EXECUTE ON FUNCTION delete_tenant(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION delete_tenant(uuid, uuid, text) TO pos_app;
