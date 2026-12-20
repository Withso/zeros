-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Owner approval outlives a process. Each short lease rotates in place so
-- neither an old lease nor a turn already spent can be used after renewal.
CREATE TABLE remote_agent_consents (
  id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL,
  org_id uuid NOT NULL,
  session_id uuid NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
  account_revision bigint NOT NULL,
  member_revision bigint NOT NULL,
  member_created_at timestamptz NOT NULL,
  approval jsonb NOT NULL CHECK (jsonb_typeof(approval) = 'object'),
  expires_at timestamptz NOT NULL,
  grant_id uuid NOT NULL UNIQUE,
  grant_expires_at timestamptz NOT NULL CHECK (grant_expires_at <= expires_at),
  remaining smallint NOT NULL DEFAULT 4 CHECK (remaining BETWEEN 0 AND 4),
  spent uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(spent) <= 64),
  FOREIGN KEY (org_id,owner_user_id) REFERENCES organization_members(org_id,user_id) ON DELETE CASCADE
);
CREATE INDEX remote_agent_consents_session ON remote_agent_consents(session_id);
CREATE INDEX remote_agent_consents_member ON remote_agent_consents(org_id,owner_user_id);
CREATE INDEX remote_agent_consents_expiry ON remote_agent_consents(expires_at);
ALTER TABLE remote_agent_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_agent_consents FORCE ROW LEVEL SECURITY;
CREATE POLICY remote_agent_consents_system ON remote_agent_consents FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
GRANT SELECT, INSERT, DELETE, UPDATE (grant_id, grant_expires_at, remaining, spent) ON remote_agent_consents TO zeros_app;
