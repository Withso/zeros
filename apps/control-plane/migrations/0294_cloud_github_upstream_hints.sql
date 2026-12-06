-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- A push moves the checked-out branch's upstream while HEAD stays put, so the
-- checkout row did not change and no catalog hint reached a Mac without a live
-- relay peer. Workers report the upstream head only when the control plane asks
-- (config.checkoutUpstream); until then these columns stay NULL.
ALTER TABLE cloud_v2_github_workspaces
  ADD COLUMN upstream_sha text CHECK (upstream_sha IS NULL OR upstream_sha ~ '^[a-f0-9]{40}$');
ALTER TABLE cloud_v2_github_workspace_repositories
  ADD COLUMN upstream_sha text CHECK (upstream_sha IS NULL OR upstream_sha ~ '^[a-f0-9]{40}$');

CREATE TRIGGER catalog_github_upstream_update AFTER UPDATE OF upstream_sha ON cloud_v2_github_workspaces
  FOR EACH ROW WHEN (OLD.upstream_sha IS DISTINCT FROM NEW.upstream_sha)
  EXECUTE FUNCTION notify_cloud_v2_catalog_row();
CREATE TRIGGER catalog_secondary_github_upstream_update AFTER UPDATE OF upstream_sha ON cloud_v2_github_workspace_repositories
  FOR EACH ROW WHEN (OLD.upstream_sha IS DISTINCT FROM NEW.upstream_sha AND NEW.checkout_boot_id IS NOT NULL)
  EXECUTE FUNCTION notify_cloud_project_catalog_change();
