-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- One observation per workspace. No process or terminal details leave the machine.
CREATE TABLE cloud_v2_program_activity (
  workspace_id uuid PRIMARY KEY REFERENCES cloud_v2_workspaces(id) ON DELETE CASCADE,
  worker_boot_id uuid NOT NULL,
  active_at timestamptz NOT NULL
);
ALTER TABLE cloud_v2_program_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_program_activity FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_program_activity USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE ON cloud_v2_program_activity TO zeros_app;
