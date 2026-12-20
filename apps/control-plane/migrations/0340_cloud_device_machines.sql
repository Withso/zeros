-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- One paired machine (a CLI on Linux, Windows or a Mac) per person and machine key. The key never leaves the machine;
-- this row holds only its public half. The machine is tied to one login at a time (provider_session_id), moved to a
-- new login only by a proof from that key. Mac app registrations keep machine_ref NULL; a machine's own command
-- registration, and later its mirrors, point at it.
CREATE TABLE cloud_v2_device_machines (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key text NOT NULL CHECK (public_key ~ '^[A-Za-z0-9_-]{43}$'),
  hardware_hash text CHECK (hardware_hash ~ '^[0-9a-f]{64}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 128),
  platform text NOT NULL CHECK (platform IN ('darwin','linux','win32')),
  shell text NOT NULL CHECK (shell IN ('posix','powershell')),
  provider_session_id text NOT NULL CHECK (char_length(provider_session_id) BETWEEN 1 AND 512),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text CHECK (revoked_reason IN ('owner','device','key_lost','account','idle')),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
  UNIQUE (user_id, id),
  UNIQUE (user_id, public_key)
);
CREATE INDEX cloud_v2_device_machines_live ON cloud_v2_device_machines(user_id, created_at) WHERE revoked_at IS NULL;
ALTER TABLE cloud_v2_device_machines ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_device_machines FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_device_machines USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_v2_device_machines TO zeros_app;

ALTER TABLE local_command_devices
  ADD COLUMN machine_ref uuid,
  ADD CONSTRAINT local_command_devices_machine FOREIGN KEY (user_id, machine_ref)
    REFERENCES cloud_v2_device_machines(user_id, id) ON DELETE CASCADE NOT VALID;
CREATE INDEX local_command_devices_machine ON local_command_devices(user_id, machine_ref) WHERE machine_ref IS NOT NULL;
