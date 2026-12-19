-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A device's latest sync grant attempt on a live connection. Kept apart from cloud_v2_connected_macs so a check-in
-- neither notifies the device nor locks the connection row.
CREATE TABLE cloud_v2_sync_check_ins (
  workspace_id uuid NOT NULL,
  user_id uuid NOT NULL,
  device_id uuid NOT NULL,
  registration_id uuid NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, user_id, device_id),
  FOREIGN KEY (workspace_id, user_id, device_id) REFERENCES cloud_v2_connected_macs(workspace_id, user_id, device_id) ON DELETE CASCADE
);
ALTER TABLE cloud_v2_sync_check_ins ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_sync_check_ins FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_sync_check_ins USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_v2_sync_check_ins TO zeros_app;
