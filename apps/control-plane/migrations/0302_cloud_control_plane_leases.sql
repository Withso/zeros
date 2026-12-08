-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Process leases (cloud/process-lease.ts, CLOUD_V2_DEVICE_PRESENCE_LEASE): one row per control-plane process that holds
-- connections in memory, renewed by that process. A handful of rows: no index beyond the key, so renewals stay HOT. A row whose expires_at has passed is dead: readers stop counting what
-- it holds at once, and after a grace period any other process deletes it and clears what it held.
CREATE TABLE cloud_control_plane_leases (
  process_id uuid PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE cloud_control_plane_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_control_plane_leases FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_control_plane_leases USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT,INSERT,UPDATE,DELETE ON cloud_control_plane_leases TO zeros_app;

-- A device stream held under a process lease: reachable while presence_stream_id is still the device's
-- liveness_stream_id and the process lease is live (cloud/local-commands/devices.ts DEVICE_REACHABLE). Writers that
-- do not know these columns leave them alone; replacing or closing the stream (liveness_stream_id) ends the hold.
ALTER TABLE local_command_devices ADD COLUMN presence_process_id uuid, ADD COLUMN presence_stream_id uuid;
CREATE INDEX local_command_devices_presence_process ON local_command_devices(presence_process_id)
  WHERE presence_process_id IS NOT NULL;
-- A process that lost its lease moves its live streams to a new one by their stream ids.
CREATE INDEX local_command_devices_liveness_stream ON local_command_devices(liveness_stream_id)
  WHERE liveness_stream_id IS NOT NULL;
