-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- What the machine itself said about its work, one row per workspace.
-- No process, terminal or program details leave the machine.
CREATE TABLE cloud_v2_machine_activity (
  workspace_id uuid PRIMARY KEY REFERENCES cloud_v2_workspaces(id) ON DELETE CASCADE,
  -- The boot whose worker last said that nothing is going on. NULL while it works.
  quiet_boot_id uuid,
  -- The boot and the time of the last program seen at work.
  program_boot_id uuid,
  program_at timestamptz,
  CHECK ((program_boot_id IS NULL) = (program_at IS NULL))
);
ALTER TABLE cloud_v2_machine_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_machine_activity FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_machine_activity USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE ON cloud_v2_machine_activity TO zeros_app;
