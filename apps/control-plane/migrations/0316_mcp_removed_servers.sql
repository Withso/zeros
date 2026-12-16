-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A removed organization MCP server waits here for 30 days so whoever could
-- remove it can bring it back (Undo), with its keys, sign-ins, accounts and
-- choices. It lives beside the live tables, never in them: list, resolve,
-- sign-in and cloud delivery read only organization_extensions and its
-- children, so a removed server reaches none of them, and its name is free to
-- reuse at once. New tables only; nothing existing is rewritten.
--
-- `server` and `exclusions` are the removed rows as to_jsonb wrote them; the
-- secret envelope inside stays sealed to its server and revision.
CREATE TABLE organization_mcp_removed (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  owner_user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  server jsonb NOT NULL CHECK (jsonb_typeof(server) = 'object'),
  exclusions jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(exclusions) = 'array'),
  -- An admin had made this shared server required (0314), so members can't turn it off.
  required boolean NOT NULL DEFAULT false,
  removed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (org_id, owner_user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX organization_mcp_removed_org ON organization_mcp_removed (org_id, owner_user_id);
CREATE INDEX organization_mcp_removed_at ON organization_mcp_removed (removed_at);

-- One member's sign-in, accounts and choices on a removed server. Keyed by
-- membership so that leaving the organization, or deleting the account,
-- erases them here as it does for a live server.
CREATE TABLE organization_mcp_removed_members (
  server_id uuid NOT NULL REFERENCES organization_mcp_removed(id) ON DELETE CASCADE,
  org_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  accounts jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(accounts) = 'array'),
  oauth jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(oauth) = 'array'),
  account_repositories jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(account_repositories) = 'array'),
  member_off jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(member_off) = 'array'),
  PRIMARY KEY (server_id, user_id),
  FOREIGN KEY (org_id, user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX organization_mcp_removed_members_member ON organization_mcp_removed_members (org_id, user_id);

ALTER TABLE organization_mcp_removed ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_removed FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_removed_system ON organization_mcp_removed FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
ALTER TABLE organization_mcp_removed_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_removed_members FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_removed_members_system ON organization_mcp_removed_members FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
GRANT SELECT, INSERT, DELETE ON organization_mcp_removed, organization_mcp_removed_members TO zeros_app;
