-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Repositories the ready build found unborn, bound to ready_copy_restore_sandbox_id.
ALTER TABLE cloud_v2_workspaces ADD COLUMN ready_copy_restore_empty_repository_ids text[];
