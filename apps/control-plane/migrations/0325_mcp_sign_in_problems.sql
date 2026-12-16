-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Why a member's last sign-in to an organization MCP server can't be used, so
-- every computer says so (Cust-MCP-Signin #3, Signin-2 #1 and #2):
--   expired   a renewal the provider refused (the grant itself is deleted);
--   client    the server takes neither Zeros' published identity nor
--             registration, or refuses the client (D33);
--   redirect  the server allows sign-in only on localhost (D34).
-- It applies only while `binding` is the server's current sign-in binding,
-- so editing the address or the client identity clears it, and a successful
-- sign-in deletes it. Display state only: no token, secret or provider text.
-- A removed server does not keep it for Undo.
CREATE TABLE organization_mcp_sign_in_problems (
  extension_id uuid NOT NULL REFERENCES organization_extensions(id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  binding text NOT NULL CHECK (binding ~ '^[a-f0-9]{64}$'),
  problem text NOT NULL CHECK (problem IN ('expired', 'client', 'redirect')),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (extension_id, owner_user_id),
  FOREIGN KEY (org_id, owner_user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX organization_mcp_sign_in_problems_owner ON organization_mcp_sign_in_problems (org_id, owner_user_id);
ALTER TABLE organization_mcp_sign_in_problems ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_sign_in_problems FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_sign_in_problems_system ON organization_mcp_sign_in_problems FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON organization_mcp_sign_in_problems TO zeros_app;

-- Why a sign-in attempt failed, for its status poll; NULL when nothing more is known.
ALTER TABLE organization_mcp_oauth_attempts
  ADD COLUMN failure_reason text CHECK (failure_reason IS NULL OR failure_reason IN ('client', 'redirect'));
