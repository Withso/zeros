-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Saved at project deletion for workspace creates and restores on a fresh disk.
ALTER TABLE cloud_v2_workspace_repositories
  ADD COLUMN setup text CHECK (setup IS NULL OR octet_length(setup) <= 8000),
  ADD COLUMN setup_script text CHECK (setup_script IS NULL OR char_length(setup_script) BETWEEN 1 AND 512);

-- A replacement VM that inherited the project build's setup.
ALTER TABLE cloud_v2_workspaces ADD COLUMN ready_copy_restore_sandbox_id text;
