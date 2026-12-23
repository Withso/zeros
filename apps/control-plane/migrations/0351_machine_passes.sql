-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A paired machine whose sign-in ran out asks with its own key for a pass, which opens only its own command routes for an
-- hour. Only the pass's digest is kept. Each use reads the machine, its sign-in and its account again, so a pass gives
-- nothing once any of them ended.
CREATE TABLE cloud_v2_machine_passes (
  pass_sha256 bytea PRIMARY KEY CHECK (octet_length(pass_sha256) = 32),
  user_id uuid NOT NULL,
  machine_id uuid NOT NULL,
  provider_session_id text NOT NULL CHECK (char_length(provider_session_id) BETWEEN 1 AND 512),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (user_id, machine_id) REFERENCES cloud_v2_device_machines(user_id, id) ON DELETE CASCADE
);
CREATE INDEX cloud_v2_machine_passes_machine ON cloud_v2_machine_passes(user_id, machine_id, created_at DESC);
ALTER TABLE cloud_v2_machine_passes ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_machine_passes FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_machine_passes USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_v2_machine_passes TO zeros_app;

-- When the last accepted pass request was signed. A request signed no later is a copy.
ALTER TABLE cloud_v2_device_machines ADD COLUMN pass_signed_at timestamptz;
