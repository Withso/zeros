-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A member's MCP sign-in belongs to an account of that member on that server.
-- This release keeps one account per member and server, its Default; the
-- grant primary key stays (extension_id, owner_user_id) until a later contract
-- migration moves it to account_id. `identity` is display text from the
-- provider (for example an address), never a token or other credential.
CREATE TABLE organization_mcp_accounts (
  id uuid PRIMARY KEY,
  extension_id uuid NOT NULL REFERENCES organization_extensions(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label text CHECK (label IS NULL OR length(label) BETWEEN 1 AND 128),
  identity text CHECK (identity IS NULL OR length(identity) BETWEEN 1 AND 512),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, extension_id, owner_user_id),
  FOREIGN KEY (org_id, owner_user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX organization_mcp_accounts_default ON organization_mcp_accounts (extension_id, owner_user_id) WHERE is_default;
CREATE INDEX organization_mcp_accounts_owner ON organization_mcp_accounts (org_id, owner_user_id);
ALTER TABLE organization_mcp_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_accounts_system ON organization_mcp_accounts FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON organization_mcp_accounts TO zeros_app;

-- NULL account_id is a grant written by an older API replica; readers treat it
-- as the owner's Default account. envelope_binding 1 seals the grant to its
-- extension (every existing row); 2 seals it to account_id. A grant may only
-- name an account of the same member and server. This release still writes
-- binding 1 so older replicas can open every grant; it only reads binding 2.
ALTER TABLE organization_mcp_oauth
  ADD COLUMN account_id uuid,
  ADD COLUMN envelope_binding smallint NOT NULL DEFAULT 1 CHECK (envelope_binding IN (1, 2)),
  ADD FOREIGN KEY (account_id, extension_id, owner_user_id)
    REFERENCES organization_mcp_accounts(id, extension_id, owner_user_id) ON DELETE CASCADE;
CREATE UNIQUE INDEX organization_mcp_oauth_account ON organization_mcp_oauth (account_id) WHERE account_id IS NOT NULL;
-- The account a sign-in attempt is for; NULL means the Default account.
ALTER TABLE organization_mcp_oauth_attempts
  ADD COLUMN account_id uuid REFERENCES organization_mcp_accounts(id) ON DELETE CASCADE;
CREATE INDEX organization_mcp_oauth_attempt_account ON organization_mcp_oauth_attempts (account_id) WHERE account_id IS NOT NULL;

-- Every existing sign-in becomes its member's Default account. Only account_id
-- is written: sign_in_revision, binding, revision and envelope stay as they
-- are, so organization_mcp_sign_in_changed and execution_mcp_oauth_fence (both
-- UPDATE OF sign_in_revision) do not fire, no turn ends, no computer reloads,
-- and every envelope still opens under its extension binding.
INSERT INTO organization_mcp_accounts (id, extension_id, org_id, owner_user_id, is_default)
  SELECT gen_random_uuid(), g.extension_id, g.org_id, g.owner_user_id, true FROM organization_mcp_oauth g;
UPDATE organization_mcp_oauth g SET account_id = a.id FROM organization_mcp_accounts a
  WHERE g.account_id IS NULL AND a.extension_id = g.extension_id AND a.owner_user_id = g.owner_user_id AND a.is_default;
