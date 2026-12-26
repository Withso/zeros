-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A personal computer whose setup waits for a new device, and when it last asked for one.
CREATE TABLE remote_machine_listening (
  machine_id uuid PRIMARY KEY REFERENCES remote_machines(id) ON DELETE CASCADE,
  -- Its own new number each time that setup begins to wait. A wish has to name it.
  listening text NOT NULL CHECK (listening ~ '^[A-Za-z0-9_-]{43}$'),
  heard_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- A device of its owner that wants to be added, and what the computer answered, sealed for that device. Both are signed texts that
-- this server only carries. Without them a row still counts as one of the few wishes within ten minutes.
CREATE TABLE remote_machine_wishes (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{43}$'),
  machine_id uuid NOT NULL REFERENCES remote_machines(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_key text NOT NULL CHECK (device_key ~ '^[A-Za-z0-9_-]{43}$'),
  wish jsonb,
  answer jsonb CHECK (answer IS NULL OR wish IS NOT NULL),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX remote_machine_wishes_of ON remote_machine_wishes (machine_id, created_at);
CREATE UNIQUE INDEX remote_machine_wishes_open ON remote_machine_wishes (machine_id) WHERE wish IS NOT NULL;

ALTER TABLE remote_machine_listening ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_machine_listening FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_machine_listening USING (app_is_system()) WITH CHECK (app_is_system());
ALTER TABLE remote_machine_wishes ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_machine_wishes FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_machine_wishes USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON remote_machine_listening, remote_machine_wishes TO zeros_app;
