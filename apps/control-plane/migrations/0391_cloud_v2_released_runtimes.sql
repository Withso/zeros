-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- The worker runtimes that were a server's current one in this channel. Each server writes its own line.
-- A runtime that was only tested never becomes current, so it has no line here.
CREATE TABLE cloud_v2_released_runtimes (
  sha256 text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  first_current_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  last_current_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  blocked_at timestamptz,
  CHECK (last_current_at >= first_current_at)
);
ALTER TABLE cloud_v2_released_runtimes ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_released_runtimes FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_released_runtimes USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE ON cloud_v2_released_runtimes TO zeros_app;
