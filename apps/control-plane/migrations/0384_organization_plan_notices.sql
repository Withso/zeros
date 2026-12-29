-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Read in the same snapshot as the grant. A scheduled start is as important as an end.
CREATE FUNCTION organization_plan_next_boundary(target_org_id uuid) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN valid_from > now() THEN valid_from WHEN valid_until > now() THEN valid_until END
  FROM public.organization_plans WHERE org_id = target_org_id
$$;
GRANT EXECUTE ON FUNCTION organization_plan_next_boundary(uuid) TO zeros_app;

CREATE TRIGGER zz_cloud_v2_authorization AFTER INSERT OR DELETE OR UPDATE ON organization_plans
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_authorization('o', 'org_id');
CREATE TRIGGER zz_cloud_v2_worker_session AFTER INSERT OR DELETE OR UPDATE ON organization_plans
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('o', 'org_id', 'org_id', 'plan', 'valid_from', 'valid_until');

-- A membership change can move another person in or out of the available places.
CREATE TRIGGER zz_cloud_v2_authorization_join AFTER INSERT ON organization_members
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_authorization('o', 'org_id');
CREATE TRIGGER zz_cloud_v2_authorization_places AFTER UPDATE OF role, created_at ON organization_members
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.created_at IS DISTINCT FROM NEW.created_at)
  EXECUTE FUNCTION notify_cloud_v2_authorization('o', 'org_id');

-- zeros-expand-exception: plan-membership Preserve all existing notices and cover the two ordering columns as well.
CREATE OR REPLACE TRIGGER zz_cloud_v2_worker_session AFTER INSERT OR DELETE OR UPDATE ON organization_members
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('o', 'org_id', 'org_id', 'user_id', 'role', 'created_at');
