-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The pull request's title as GitHub last returned it, shown in the sidebar's
-- PR mark and hover card. Written beside pr_number by every PR read, create,
-- sync and rename; NULL until then, and cleared with the PR when the branch
-- changes. A rename alone changes no other PR column, so its own triggers send
-- the catalog hint.
ALTER TABLE cloud_v2_github_workspaces
  ADD COLUMN pr_title text;
ALTER TABLE cloud_v2_github_workspace_repositories
  ADD COLUMN pr_title text;

CREATE TRIGGER catalog_github_pr_title_update AFTER UPDATE OF pr_title ON cloud_v2_github_workspaces
  FOR EACH ROW WHEN (OLD.pr_title IS DISTINCT FROM NEW.pr_title)
  EXECUTE FUNCTION notify_cloud_v2_catalog_row();
CREATE TRIGGER catalog_secondary_github_pr_title_update AFTER UPDATE OF pr_title ON cloud_v2_github_workspace_repositories
  FOR EACH ROW WHEN (OLD.pr_title IS DISTINCT FROM NEW.pr_title AND NEW.checkout_boot_id IS NOT NULL)
  EXECUTE FUNCTION notify_cloud_project_catalog_change();
