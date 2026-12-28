-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

CREATE TABLE cloud_v2_kept_machines (
  workspace_id uuid NOT NULL REFERENCES cloud_v2_workspaces(id) ON DELETE CASCADE,
  sandbox_id text NOT NULL,
  reason text NOT NULL,
  kept_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  removed_at timestamptz,
  PRIMARY KEY (workspace_id, sandbox_id)
);

SELECT set_config('app.system','on',true);
INSERT INTO cloud_v2_kept_machines (workspace_id, sandbox_id, reason, kept_at)
SELECT id, lost_work_machine, 'legacy', coalesce(lost_work_since, updated_at)
FROM cloud_v2_workspaces WHERE lost_work_machine IS NOT NULL;
SELECT set_config('app.system','',true);

ALTER TABLE cloud_v2_kept_machines ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_kept_machines FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_kept_machines USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE ON cloud_v2_kept_machines TO zeros_app;
