-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- The contract step for MCP accounts (0311), built additively. A member's
-- sign-in for one of several accounts on a server lives here, keyed by
-- (extension_id, account_id) and sealed to its account (envelope_binding 2).
-- organization_mcp_oauth keeps the one grant per member and server it always
-- held, so released replicas, its triggers and the turn fences on it work as
-- before; each account's grant lives in exactly one of the two tables.
-- Nothing existing is rewritten: no row of organization_extensions or
-- organization_mcp_oauth changes, so no cloud turn ends and no computer
-- reloads. Inserting or deleting here fires nothing: a turn that loses an
-- account's grant gets a sign-in error on its next call instead of ending.
CREATE TABLE organization_mcp_account_grants (
  extension_id uuid NOT NULL,
  account_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  binding text NOT NULL CHECK (binding ~ '^[a-f0-9]{64}$'),
  revision integer NOT NULL CHECK (revision > 0),
  envelope jsonb NOT NULL,
  refresh_claim uuid,
  refresh_started_at timestamptz,
  access_expires_at timestamptz,
  refreshable boolean NOT NULL DEFAULT false,
  sign_in_revision integer NOT NULL DEFAULT 1 CHECK (sign_in_revision > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (extension_id, account_id),
  UNIQUE (account_id),
  FOREIGN KEY (account_id, extension_id, owner_user_id)
    REFERENCES organization_mcp_accounts(id, extension_id, owner_user_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, owner_user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX organization_mcp_account_grants_owner ON organization_mcp_account_grants (extension_id, owner_user_id);
ALTER TABLE organization_mcp_account_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_account_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_account_grants_system ON organization_mcp_account_grants FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON organization_mcp_account_grants TO zeros_app;

-- A removed server (0316) keeps these grants for Undo like its other sign-ins.
ALTER TABLE organization_mcp_removed_members
  ADD COLUMN account_grants jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(account_grants) = 'array');
