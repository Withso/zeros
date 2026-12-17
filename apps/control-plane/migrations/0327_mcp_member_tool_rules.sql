-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- U9 (Cust-MCP-Roles #2): a member makes an organization-shared server's tool
-- rules stricter for themselves, never looser. `rules` has the shape of a
-- server's `tool_permissions` (v 1, group defaults, per-tool modes). Whether a
-- tool only reads is known only when a chat lists its tools, so resolve sends
-- these rules beside the admin's, and the runtime applies the stricter of the
-- two for each tool (Off over Ask over Allow). No row means no rules of their
-- own. Like the member choices (0312) it lives beside the server, never in
-- organization_extensions: writing that table ends running cloud turns.
-- Leaving the organization removes the rules with the membership.
CREATE TABLE organization_mcp_member_tool_rules (
  extension_id uuid NOT NULL REFERENCES organization_extensions(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rules jsonb NOT NULL CHECK (jsonb_typeof(rules) = 'object' AND rules @> '{"v": 1}'::jsonb AND octet_length(rules::text) <= 262144),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (extension_id, user_id),
  FOREIGN KEY (org_id, user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX organization_mcp_member_tool_rules_member ON organization_mcp_member_tool_rules (org_id, user_id);

-- A removed server (0316) keeps each member's rules for Undo like their other choices.
ALTER TABLE organization_mcp_removed_members
  ADD COLUMN member_tool_rules jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(member_tool_rules) = 'array');

ALTER TABLE organization_mcp_member_tool_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_member_tool_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_member_tool_rules_system ON organization_mcp_member_tool_rules FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON organization_mcp_member_tool_rules TO zeros_app;
