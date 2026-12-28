-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- No backfill: absence leaves the account's existing Pro window and seats in effect.
CREATE TYPE organization_plan_id AS ENUM ('free', 'lite', 'pro', 'max', 'ultra', 'internal');
CREATE TABLE organization_plans (
  org_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  plan organization_plan_id NOT NULL,
  source text NOT NULL DEFAULT 'operator' CHECK (source = 'operator'),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz CHECK (valid_until > valid_from),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE organization_plan_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  previous_plan organization_plan_id,
  next_plan organization_plan_id,
  previous_valid_from timestamptz,
  next_valid_from timestamptz,
  previous_valid_until timestamptz,
  next_valid_until timestamptz,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 512),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (previous_plan IS NOT NULL OR next_plan IS NOT NULL)
);
CREATE INDEX organization_plan_changes_org ON organization_plan_changes(org_id, id);
CREATE INDEX organization_plan_changes_actor ON organization_plan_changes(actor_user_id) WHERE actor_user_id IS NOT NULL;

ALTER TABLE organization_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_plans_read ON organization_plans FOR SELECT
  USING (app_is_system() OR org_id IN (SELECT app_user_org_ids()));
CREATE POLICY organization_plans_owner ON organization_plans FOR ALL
  USING (current_user = pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = 'public.organization_plans'::regclass)));
ALTER TABLE organization_plan_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_plan_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_plan_changes_owner ON organization_plan_changes FOR ALL
  USING (current_user = pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = 'public.organization_plan_changes'::regclass)));

-- zeros-expand-exception: privilege-tightening Remove the default 0004 grants on these new tables.
REVOKE ALL ON organization_plans, organization_plan_changes FROM PUBLIC, zeros_app;
-- zeros-expand-exception: privilege-tightening The audit sequence belongs to the operator alone.
REVOKE ALL ON SEQUENCE organization_plan_changes_id_seq FROM PUBLIC, zeros_app;
GRANT SELECT ON organization_plans TO zeros_app;

CREATE FUNCTION organization_plan_at(target_org_id uuid, at timestamptz) RETURNS organization_plan_id
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT plan FROM public.organization_plans
  WHERE org_id = target_org_id AND valid_from <= at AND (valid_until IS NULL OR at < valid_until)
$$;

-- The operator binds app.user_id and app.organization_plan_reason in the same transaction.
CREATE FUNCTION record_organization_plan_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    -- The foreign key cascades to both tables. Only a BEFORE trigger still runs inside it.
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.org_id <> NEW.org_id THEN
    RAISE EXCEPTION 'organization plan cannot move between organizations';
  END IF;
  IF public.app_current_user() IS NULL THEN
    RAISE EXCEPTION 'organization plan actor required';
  END IF;
  INSERT INTO public.organization_plan_changes
    (org_id, previous_plan, next_plan, previous_valid_from, next_valid_from, previous_valid_until, next_valid_until, actor_user_id, reason)
  VALUES (coalesce(NEW.org_id, OLD.org_id), OLD.plan, NEW.plan, OLD.valid_from, NEW.valid_from, OLD.valid_until, NEW.valid_until,
          public.app_current_user(), current_setting('app.organization_plan_reason', true));
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' THEN
    NEW.revision := OLD.revision + 1;
    NEW.updated_at := clock_timestamp();
  END IF;
  RETURN NEW;
END;
$$;
-- After insertion so an upsert records only its actual outcome.
CREATE TRIGGER organization_plan_given AFTER INSERT ON organization_plans
  FOR EACH ROW EXECUTE FUNCTION record_organization_plan_change();
CREATE TRIGGER organization_plan_changed BEFORE UPDATE OR DELETE ON organization_plans
  FOR EACH ROW EXECUTE FUNCTION record_organization_plan_change();

CREATE FUNCTION guard_organization_plan_history() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND OLD.actor_user_id IS NOT NULL AND NEW.actor_user_id IS NULL
      AND (to_jsonb(NEW) - 'actor_user_id') = (to_jsonb(OLD) - 'actor_user_id')
      AND (pg_trigger_depth() > 1 OR EXISTS (
        SELECT 1 FROM public.users WHERE id = OLD.actor_user_id AND auth_status = 'deleted' AND deleted_at IS NOT NULL
      )) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'organization_plan_changes is append-only' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER organization_plan_history_append_only BEFORE UPDATE OR DELETE ON organization_plan_changes
  FOR EACH ROW EXECUTE FUNCTION guard_organization_plan_history();
-- zeros-expand-exception: truncate-guard This trigger rejects truncation of the new audit table.
CREATE TRIGGER organization_plan_history_no_truncate BEFORE TRUNCATE ON organization_plan_changes
  FOR EACH STATEMENT EXECUTE FUNCTION guard_organization_plan_history();

-- Final account erasure keeps the users row, so ON DELETE SET NULL alone misses it.
CREATE FUNCTION purge_organization_plan_actor(target_user_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF public.app_is_system() IS NOT TRUE THEN
    RAISE EXCEPTION 'system context required' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = target_user_id AND auth_status = 'deleted' AND deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'account purge state mismatch' USING ERRCODE = '55000';
  END IF;
  UPDATE public.organization_plan_changes SET actor_user_id = NULL WHERE actor_user_id = target_user_id;
END;
$$;
-- zeros-expand-exception: privilege-tightening Limit execution of new functions to their intended callers.
REVOKE ALL ON FUNCTION organization_plan_at(uuid,timestamptz), record_organization_plan_change(), guard_organization_plan_history(), purge_organization_plan_actor(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION organization_plan_at(uuid,timestamptz), purge_organization_plan_actor(uuid) TO zeros_app;
