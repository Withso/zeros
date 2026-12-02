-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

CREATE TABLE dev_chat_write_observations (
  workspace_id uuid PRIMARY KEY REFERENCES cloud_v2_workspaces(id) ON DELETE CASCADE,
  org_id uuid NOT NULL,
  chat_id text NOT NULL CHECK (char_length(chat_id) BETWEEN 1 AND 256),
  observation_id uuid NOT NULL,
  preview_key text NOT NULL CHECK (preview_key ~ '^[a-z0-9]{8}\.[a-f0-9]{12}$'),
  actor_id uuid NOT NULL,
  session_hash bytea NOT NULL CHECK (octet_length(session_hash) = 32),
  worker_boot_id uuid NOT NULL,
  access_epoch bigint NOT NULL,
  expires_at timestamptz NOT NULL,
  writes integer NOT NULL DEFAULT 0 CHECK (writes >= 0)
);
ALTER TABLE dev_chat_write_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE dev_chat_write_observations FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON dev_chat_write_observations USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT,INSERT,UPDATE ON dev_chat_write_observations TO zeros_app;
