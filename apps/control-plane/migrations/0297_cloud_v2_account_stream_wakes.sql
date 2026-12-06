-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Account-stream wake coverage (A2): a change to any input of AccountStreamStore.read that can end someone's access
-- notifies zeros_cloud_v2_authorization (0255's channel and payload), so a stream's proof may outlive the relay's 5 s
-- window. Each fires only on the change the read depends on, never on routine writes. The guard test
-- (account-stream-wakes.integration.test.ts) pins these definitions against ACCOUNT_STREAM_INPUTS.

-- An organization deleted or with cloud workspaces turned off.
CREATE TRIGGER zz_cloud_v2_authorization AFTER UPDATE OF deleted_at, cloud_workspaces_allowed ON organizations
  FOR EACH ROW WHEN (OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.cloud_workspaces_allowed IS DISTINCT FROM NEW.cloud_workspaces_allowed)
  EXECUTE FUNCTION notify_cloud_v2_authorization('o', 'id');

-- Personal Pro: an entitlement or staff benefit written in any transaction (the fence notifies only when it ends work).
CREATE TRIGGER zz_cloud_v2_authorization AFTER INSERT OR UPDATE OR DELETE ON account_entitlements
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_authorization('u', 'user_id');
CREATE TRIGGER zz_cloud_v2_authorization AFTER INSERT OR UPDATE OR DELETE ON staff_pro_benefits
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_authorization('u', 'user_id');

-- The read depends on the workspace's state only at deleting and deleted, so a wake or stop does not notify.
-- source_pending, private_owner_user_id and org_id already notify (zz_cloud_v2_authorization, zz_cloud_v2_authorization_access).
CREATE TRIGGER zz_cloud_v2_authorization_standing AFTER UPDATE OF state, creator_user_id, execution_mode ON cloud_v2_workspaces
  FOR EACH ROW WHEN ((NEW.state IN ('deleting', 'deleted') AND OLD.state NOT IN ('deleting', 'deleted'))
    OR OLD.creator_user_id IS DISTINCT FROM NEW.creator_user_id OR OLD.execution_mode IS DISTINCT FROM NEW.execution_mode)
  EXECUTE FUNCTION notify_cloud_v2_authorization('w', 'id');

-- A member leaving: as a reader, and as a creator whose workspaces others read through them.
CREATE TRIGGER zz_cloud_v2_authorization AFTER DELETE OR UPDATE OF org_id, user_id ON organization_members
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_authorization('o', 'org_id');

-- An account disabled or deleted: every organization it belongs to, since others read its workspaces through it.
-- SECURITY DEFINER: every membership, whatever row security the writing transaction runs under.
CREATE FUNCTION notify_cloud_v2_account_organizations() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE organization uuid;
BEGIN
  FOR organization IN SELECT m.org_id FROM public.organization_members m WHERE m.user_id = NEW.id ORDER BY m.org_id LOOP
    PERFORM pg_notify('zeros_cloud_v2_authorization', 'o:' || organization::text);
  END LOOP;
  RETURN NULL;
END;
$$;
-- zeros-expand-exception: privilege-tightening Removes PUBLIC EXECUTE only from the new account fan-out trigger function
REVOKE ALL ON FUNCTION notify_cloud_v2_account_organizations() FROM PUBLIC;
CREATE TRIGGER zz_cloud_v2_authorization_account AFTER UPDATE OF auth_status, deleted_at ON users
  FOR EACH ROW WHEN (OLD.auth_status IS DISTINCT FROM NEW.auth_status OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
  EXECUTE FUNCTION notify_cloud_v2_account_organizations();
