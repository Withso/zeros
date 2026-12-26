-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Who switched GitHub off for all their own computers. No row: a computer may use it as them, for the repositories they named.
CREATE TABLE remote_github_off (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  since timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE remote_github_off ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_github_off FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_github_off USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON remote_github_off TO zeros_app;

-- What an access under a standing permission hangs on, beside the computer in remote_github_access: once one of these is gone,
-- it is taken back before its time. Null for an access that a person pressed for. No foreign key: ending a GitHub connection
-- must never remove what has yet to be revoked.
ALTER TABLE remote_github_revocations
  ADD COLUMN device_key text CHECK (device_key ~ '^[A-Za-z0-9_-]{43}$'),
  ADD COLUMN connection_id uuid;
ALTER TABLE remote_github_access ADD COLUMN standing boolean NOT NULL DEFAULT false;
