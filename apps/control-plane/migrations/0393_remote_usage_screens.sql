-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A short lease for each computer showing a chat. No information about what is shown.
CREATE TABLE remote_usage_screens (
  machine_id uuid PRIMARY KEY REFERENCES remote_machines(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  until_at timestamptz NOT NULL
);
CREATE INDEX remote_usage_active ON remote_usage_screens(org_id, until_at);
ALTER TABLE remote_usage_screens ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_usage_screens FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_usage_screens USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON remote_usage_screens TO zeros_app;
