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

-- Only the last configuration refusal of the currently bound boot.
ALTER TABLE cloud_v2_workspaces
  ADD COLUMN worker_refusal_code text,
  ADD COLUMN worker_refused_at timestamptz;

-- Evidence outlives the workspace and organization. No references to live rows.
CREATE TABLE cloud_v2_deletion_receipts (
  operation_id text PRIMARY KEY CHECK (operation_id ~ '^bdop_[a-f0-9]{32}$'),
  sandbox_id text NOT NULL,
  workspace_id uuid,
  org_id uuid,
  kind text NOT NULL CHECK (kind IN ('workspace','backup-copy','recovery','computer-build','ready-copy','ready-copy-test','base-build')),
  status text NOT NULL CHECK (status IN ('pending','processing','blocked','completed','unknown')),
  stage text,
  expected_by timestamptz,
  requested_at timestamptz NOT NULL,
  last_checked_at timestamptz,
  completed_at timestamptz,
  next_check_at timestamptz,
  checks integer NOT NULL DEFAULT 0,
  alerted_at timestamptz,
  CHECK (status = 'completed' OR completed_at IS NULL),
  CHECK ((status IN ('completed','unknown')) = (next_check_at IS NULL))
);
CREATE INDEX cloud_v2_deletion_receipts_due ON cloud_v2_deletion_receipts(next_check_at,operation_id) WHERE next_check_at IS NOT NULL;
ALTER TABLE cloud_v2_deletion_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_deletion_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_deletion_receipts USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE ON cloud_v2_deletion_receipts TO zeros_app;
