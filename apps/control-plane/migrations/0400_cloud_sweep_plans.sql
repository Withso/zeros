-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Reference rules once so PostgreSQL can inline both functions and see the cost of resolving a plan.
CREATE FUNCTION cloud_organization_enabled_with_rules(o public.organizations, rules jsonb) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN (CASE WHEN o.is_personal THEN coalesce(current_setting('app.cloud_personal', true), '0') = '1'
                         ELSE o.cloud_workspaces_allowed END)
    THEN coalesce((rules->>'cloud')::boolean,
                  CASE WHEN o.is_personal THEN public.account_pro_active(o.created_by) ELSE true END)
    ELSE false END
$$;
GRANT EXECUTE ON FUNCTION cloud_organization_enabled_with_rules(public.organizations,jsonb) TO zeros_app;

-- Keep both arms. PostgreSQL charges both lookups when choosing a join but executes just one.
-- Folding them together makes a single workspace check scan unrelated organizations and members.
-- zeros-expand-exception: organization-cloud Keep the single-organization signature and resolve the same rules for existing callers.
CREATE OR REPLACE FUNCTION cloud_organization_enabled(o public.organizations) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT public.cloud_organization_enabled_with_rules(o,
    CASE WHEN o.is_personal THEN public.organization_plan_rules(o.id)
         ELSE public.organization_plan_rules(o.id) END)
$$;

-- The lookup always targets one primary key. Reuse its query plan from the first call,
-- still reading the current row and validity window. Preserve this SET on replacement.
ALTER FUNCTION public.organization_plan_at(uuid,timestamptz) SET plan_cache_mode = force_generic_plan;
