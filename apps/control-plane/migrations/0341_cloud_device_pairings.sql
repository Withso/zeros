-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- An app's approver key: one per account and app install, held by the app (its private half never leaves it). A
-- device pins it at pairing and later verifies approvals it signs; this row lets the app be shown and revoked.
CREATE TABLE cloud_v2_approver_keys (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_id text NOT NULL CHECK (key_id ~ '^[0-9a-f]{64}$'),
  public_key text NOT NULL CHECK (public_key ~ '^[A-Za-z0-9_-]{43}$'),
  device_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  PRIMARY KEY (user_id, key_id),
  FOREIGN KEY (user_id, device_id) REFERENCES local_command_devices(user_id, device_id) ON DELETE CASCADE
);

-- A pairing from a Cloud chat (`zeros connect zc-…`). Only the code's digest is kept. Single use: a redeem moves it
-- from pending exactly once. It lives at most 10 minutes; both confirmations must land within them. Ended rows are
-- erased a day later.
CREATE TABLE cloud_v2_device_pairings (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES cloud_v2_workspaces(id) ON DELETE CASCADE,
  chat_id text NOT NULL CHECK (char_length(chat_id) BETWEEN 1 AND 256),
  code_digest bytea NOT NULL UNIQUE CHECK (octet_length(code_digest) = 32),
  approver_key_id text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','redeemed','confirmed','cancelled')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  ended_at timestamptz,
  redeemed_at timestamptz,
  redeem_request_id uuid,
  redeem_session_id text CHECK (char_length(redeem_session_id) BETWEEN 1 AND 512),
  machine_key text CHECK (machine_key ~ '^[A-Za-z0-9_-]{43}$'),
  machine_name text CHECK (char_length(machine_name) BETWEEN 1 AND 128),
  machine_platform text CHECK (machine_platform IN ('darwin','linux','win32')),
  machine_shell text CHECK (machine_shell IN ('posix','powershell')),
  machine_hardware_hash text CHECK (machine_hardware_hash ~ '^[0-9a-f]{64}$'),
  machine_ref uuid,
  device_confirmed_at timestamptz,
  device_signature text CHECK (device_signature ~ '^[A-Za-z0-9_-]{86}$'),
  app_confirmed_at timestamptz,
  app_signature text CHECK (app_signature ~ '^[A-Za-z0-9_-]{86}$'),
  failed_redeems integer NOT NULL DEFAULT 0 CHECK (failed_redeems >= 0),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes'),
  CHECK ((state IN ('pending','redeemed')) = (ended_at IS NULL)),
  CHECK (state = 'pending' OR state = 'cancelled' OR (redeemed_at IS NOT NULL AND redeem_session_id IS NOT NULL AND machine_key IS NOT NULL)),
  CHECK (state <> 'confirmed' OR (machine_ref IS NOT NULL AND device_confirmed_at IS NOT NULL AND app_confirmed_at IS NOT NULL)),
  FOREIGN KEY (user_id, approver_key_id) REFERENCES cloud_v2_approver_keys(user_id, key_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, machine_ref) REFERENCES cloud_v2_device_machines(user_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX cloud_v2_device_pairings_chat ON cloud_v2_device_pairings(user_id, workspace_id, chat_id) WHERE state IN ('pending','redeemed');
CREATE INDEX cloud_v2_device_pairings_open ON cloud_v2_device_pairings(user_id) WHERE state IN ('pending','redeemed');
CREATE INDEX cloud_v2_device_pairings_erase ON cloud_v2_device_pairings((coalesce(ended_at, expires_at)));

-- A paired machine's link to a workspace, made only by a pairing both sides confirmed. Commands to it (a later
-- change) use its own window; the Macs links in cloud_v2_connected_macs are unaffected.
CREATE TABLE cloud_v2_machine_links (
  workspace_id uuid NOT NULL REFERENCES cloud_v2_workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  machine_id uuid NOT NULL,
  pairing_id uuid,
  connected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_used_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  disconnected_at timestamptz,
  PRIMARY KEY (workspace_id, user_id, machine_id),
  FOREIGN KEY (user_id, machine_id) REFERENCES cloud_v2_device_machines(user_id, id) ON DELETE CASCADE
);
CREATE INDEX cloud_v2_machine_links_machine ON cloud_v2_machine_links(user_id, machine_id) WHERE disconnected_at IS NULL;

ALTER TABLE cloud_v2_approver_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_approver_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_approver_keys USING (app_is_system()) WITH CHECK (app_is_system());
ALTER TABLE cloud_v2_device_pairings ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_device_pairings FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_device_pairings USING (app_is_system()) WITH CHECK (app_is_system());
ALTER TABLE cloud_v2_machine_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_machine_links FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_machine_links USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_v2_approver_keys, cloud_v2_device_pairings, cloud_v2_machine_links TO zeros_app;
