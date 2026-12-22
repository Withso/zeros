-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- The one-use claim commits before GitHub is called. Deleting a person or a
-- machine must never delete an outstanding revocation.
CREATE TABLE remote_github_claims (
  claim bytea PRIMARY KEY CHECK (octet_length(claim) = 32),
  expires_at timestamptz NOT NULL
);
CREATE INDEX remote_github_claim_expiry ON remote_github_claims(expires_at);
ALTER TABLE remote_github_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_github_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_github_claims USING (app_is_system()) WITH CHECK (app_is_system());

-- Only pushes have an audit record. A fetch leaves just its one-hour claim.
CREATE TABLE remote_github_access (
  claim bytea PRIMARY KEY CHECK (octet_length(claim) = 32),
  machine_id uuid NOT NULL,
  user_id uuid,
  repository_id bigint CHECK (repository_id > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  result text NOT NULL CHECK (result IN ('unavailable','issued','device-clock-wrong','not-a-member','not-allowed','github-app-required','repository-refused')),
  CHECK (result <> 'issued' OR (repository_id IS NOT NULL AND user_id IS NOT NULL))
);

-- Independent of the 30-day audit lifetime, even during a long outage.
CREATE TABLE remote_github_revocations (
  claim bytea PRIMARY KEY CHECK (octet_length(claim) = 32),
  revoke_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  key_version integer NOT NULL CHECK (key_version > 0),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 10 AND 2048),
  auth_tag bytea NOT NULL CHECK (octet_length(auth_tag) = 16)
);
CREATE INDEX remote_github_revoke ON remote_github_revocations(revoke_at);
ALTER TABLE remote_github_revocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_github_revocations FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_github_revocations USING (app_is_system()) WITH CHECK (app_is_system());
CREATE INDEX remote_github_retention ON remote_github_access(created_at);
ALTER TABLE remote_github_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_github_access FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_github_access USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON remote_github_access, remote_github_revocations, remote_github_claims TO zeros_app;
