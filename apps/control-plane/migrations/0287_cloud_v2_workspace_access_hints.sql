-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- A workspace's private owner and organization decide who may read it, but no fence or security event notifies their
-- change, so a reader's proof stayed good for the rest of its window. The account stream and the execution token cache
-- both drop what they hold for the workspace on this hint and read access again (0255's channel and payload). Neither
-- column changes in normal operation, so this never notifies on writes the hint does not concern.
CREATE TRIGGER zz_cloud_v2_authorization_access AFTER UPDATE OF private_owner_user_id, org_id ON cloud_v2_workspaces
  FOR EACH ROW WHEN (OLD.private_owner_user_id IS DISTINCT FROM NEW.private_owner_user_id OR OLD.org_id IS DISTINCT FROM NEW.org_id)
  EXECUTE FUNCTION notify_cloud_v2_authorization('w', 'id');
