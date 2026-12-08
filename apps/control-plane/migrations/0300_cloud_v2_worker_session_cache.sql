-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Worker session verdicts (cloud/worker-session-cache.ts, CLOUD_V2_WORKER_SESSION_CACHE): a change to any input of the
-- cached worker session read, or of the environment-reload read it lets a poll skip, notifies
-- zeros_cloud_v2_worker_session in the writing transaction with w:, o: or u: and the row's id. The cache drops the
-- matching entries; the guard tests (worker-session-cache.integration.test.ts) pin these triggers against
-- WORKER_SESSION_CACHE_INPUTS, and the cache checks at run time that every one exists, is enabled and is row-level.
-- Clock-driven changes (Hold windows, entitlement validity) end an entry at their next boundary instead.
--
-- Every trigger is a plain AFTER trigger: the function compares the covered columns (TG_ARGV[2] onwards) between OLD
-- and NEW itself, so a BEFORE trigger that rewrites a column the statement did not name (as
-- guard_cloud_v2_recovery_workspace sets state) still notifies. A row without an id sends a bare flush.
CREATE FUNCTION notify_cloud_v2_worker_session() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  current_row jsonb := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  previous_row jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END;
  current_id text := current_row ->> TG_ARGV[1];
  previous_id text := previous_row ->> TG_ARGV[1];
  changed boolean := TG_OP <> 'UPDATE' OR TG_NARGS <= 2;
  i integer;
BEGIN
  IF NOT changed THEN
    FOR i IN 2 .. TG_NARGS - 1 LOOP
      IF (current_row -> TG_ARGV[i]) IS DISTINCT FROM (previous_row -> TG_ARGV[i]) THEN changed := true; EXIT; END IF;
    END LOOP;
  END IF;
  IF NOT changed THEN RETURN NULL; END IF;
  IF current_id IS NULL THEN
    PERFORM pg_notify('zeros_cloud_v2_worker_session', 'flush');
  ELSE
    PERFORM pg_notify('zeros_cloud_v2_worker_session', TG_ARGV[0] || ':' || current_id);
  END IF;
  IF previous_id IS NOT NULL AND previous_id IS DISTINCT FROM current_id THEN
    PERFORM pg_notify('zeros_cloud_v2_worker_session', TG_ARGV[0] || ':' || previous_id);
  END IF;
  RETURN NULL;
END $$;

-- The session's token, boot and live-access columns, and the reload read's workspace predicate. A new workspace
-- cannot end an existing verdict (refusals are never kept), so INSERT does not notify.
CREATE TRIGGER zz_cloud_v2_worker_session AFTER DELETE OR UPDATE ON cloud_v2_workspaces
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('w', 'id', 'id', 'worker_token_hash', 'worker_boot_id', 'state',
    'execution_mode', 'access_epoch', 'login_revision', 'org_id', 'creator_user_id', 'archived_at', 'execution_transition_id');

-- The reload read: which pins exist, and which sources they join.
CREATE TRIGGER zz_cloud_v2_worker_session AFTER INSERT OR DELETE OR UPDATE ON cloud_workspace_environment_current_pins
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('w', 'workspace_id');
CREATE TRIGGER zz_cloud_v2_worker_session AFTER INSERT OR DELETE OR UPDATE ON cloud_v2_github_sources
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('w', 'workspace_id', 'workspace_id', 'source_repository', 'repository_id');

-- Live access: the organization, the creator's membership and account, and Hold. A new member can put another member
-- on Hold through the seat limits, so membership INSERT notifies too.
CREATE TRIGGER zz_cloud_v2_worker_session AFTER DELETE OR UPDATE ON organizations
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('o', 'id', 'id', 'deleted_at', 'cloud_workspaces_allowed', 'is_personal', 'created_by');
CREATE TRIGGER zz_cloud_v2_worker_session AFTER INSERT OR DELETE OR UPDATE ON organization_members
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('o', 'org_id', 'org_id', 'user_id');
CREATE TRIGGER zz_cloud_v2_worker_session AFTER INSERT OR DELETE OR UPDATE ON organization_member_seat_periods
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('o', 'org_id', 'org_id', 'user_id', 'hold_periods');
CREATE TRIGGER zz_cloud_v2_worker_session AFTER DELETE OR UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('u', 'id', 'id', 'auth_status', 'deleted_at', 'staff_role');

-- Personal organizations: the owner's Pro (account_pro_active).
CREATE TRIGGER zz_cloud_v2_worker_session AFTER INSERT OR DELETE OR UPDATE ON account_entitlements
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('u', 'user_id', 'user_id', 'plan', 'cloud_workspaces_allowed', 'status',
    'valid_from', 'valid_until');
CREATE TRIGGER zz_cloud_v2_worker_session AFTER INSERT OR DELETE OR UPDATE ON staff_pro_benefits
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('u', 'user_id', 'user_id', 'revoked_at');
