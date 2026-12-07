-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- An AFTER UPDATE OF trigger fires only for the columns an UPDATE statement names, not for a column a BEFORE trigger
-- rewrites. Three BEFORE triggers rewrite columns these fences watch:
--   guard_cloud_v2_recovery_workspace (0250) sets cloud_v2_workspaces.state to 'failed' on an UPDATE that names only
--     error_code, attempts or boat_sandbox_id, once a recovery attempt's deadline has passed;
--   account_staff_revision bumps users.auth_revision on an UPDATE that names only staff_role;
--   erase_cloud_execution_material (0239) sets a context's state to 'revoked' on an UPDATE that names only user_id
--     (a deleted account's ON DELETE SET NULL).
-- Each fence below becomes a plain AFTER UPDATE row trigger whose WHEN reads the final NEW (after every BEFORE trigger),
-- so it fires on a rewrite. Each still fires wherever it fired before: the two workspace fences also fire on any update
-- of an inactive or archived workspace, which sweeps work a fence left behind as their column lists did. The trigger
-- functions are unchanged. Every other AFTER UPDATE OF trigger on a table with a rewriting BEFORE trigger either watches
-- a column no BEFORE trigger rewrites or has a WHEN that the rewritten value cannot satisfy (fence-rewrites test).

-- zeros-expand-exception: fence-before-rewrites Same name and function; the column list becomes an OLD/NEW compare in WHEN, so a BEFORE trigger's rewrite fires it.
CREATE OR REPLACE TRIGGER execution_workspace_fence AFTER UPDATE ON cloud_v2_workspaces
  FOR EACH ROW WHEN ((OLD.state, OLD.archived_at, OLD.access_epoch, OLD.stop_generation, OLD.worker_boot_id, OLD.worker_token_hash,
    OLD.execution_mode) IS DISTINCT FROM (NEW.state, NEW.archived_at, NEW.access_epoch, NEW.stop_generation, NEW.worker_boot_id,
    NEW.worker_token_hash, NEW.execution_mode)
    OR NEW.state NOT IN ('creating','starting','running') OR NEW.archived_at IS NOT NULL)
  EXECUTE FUNCTION fence_cloud_execution_authority();

-- zeros-expand-exception: fence-before-rewrites Same name and function; the column list becomes an OLD/NEW compare in WHEN, so a BEFORE trigger's rewrite fires it.
CREATE OR REPLACE TRIGGER local_command_workspace_fence AFTER UPDATE ON cloud_v2_workspaces
  FOR EACH ROW WHEN (NEW.state NOT IN ('creating','starting','running') OR NEW.archived_at IS NOT NULL
    OR NEW.access_epoch IS DISTINCT FROM OLD.access_epoch OR NEW.stop_generation IS DISTINCT FROM OLD.stop_generation
    OR NEW.worker_boot_id IS DISTINCT FROM OLD.worker_boot_id)
  EXECUTE FUNCTION erase_local_commands();

-- zeros-expand-exception: fence-before-rewrites Same name and function; the column list becomes an OLD/NEW compare in WHEN, so a BEFORE trigger's rewrite fires it.
CREATE OR REPLACE TRIGGER cloud_v2_prompts_authority AFTER UPDATE ON cloud_v2_workspaces
  FOR EACH ROW WHEN (NEW.access_epoch IS DISTINCT FROM OLD.access_epoch OR NEW.state IS DISTINCT FROM OLD.state)
  EXECUTE FUNCTION fence_cloud_v2_prompts();

-- zeros-expand-exception: fence-before-rewrites Same name and function; the column list becomes an OLD/NEW compare in WHEN, so a BEFORE trigger's rewrite fires it.
CREATE OR REPLACE TRIGGER execution_user_fence AFTER UPDATE ON users
  FOR EACH ROW WHEN (OLD.auth_revision IS DISTINCT FROM NEW.auth_revision OR OLD.auth_status IS DISTINCT FROM NEW.auth_status
    OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
  EXECUTE FUNCTION fence_cloud_execution_authority();

-- zeros-expand-exception: fence-before-rewrites Same name and function; the column list becomes an OLD/NEW compare in WHEN, so a BEFORE trigger's rewrite fires it.
CREATE OR REPLACE TRIGGER authority_event_revoked AFTER UPDATE ON cloud_v2_execution_contexts
  FOR EACH ROW WHEN (OLD.state = 'active' AND NEW.state = 'revoked' AND NEW.reason IN ('access_revoked','actor_changed','cancelled'))
  EXECUTE FUNCTION record_cloud_authority_event();
