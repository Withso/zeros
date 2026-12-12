-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- D86: the account each MCP server of a shared cloud turn signs in with, by
-- server ID, recorded when the turn's material is sealed. It stays beside the
-- material, never inside it: a replica that re-issues the lease parses the
-- material strictly. NULL: the turn started before accounts were recorded, and
-- uses the current account.
ALTER TABLE cloud_v2_execution_contexts ADD COLUMN mcp_accounts jsonb;

-- D87: an older one-per-person workspace's MCP servers. `delivered` is what its
-- last configuration delivered; `kept` the servers a member's choice (turn-off,
-- Used in) has since left out that a turn already running may still call,
-- cleared when the worker reports idle. Only those keep signing in.
CREATE TABLE cloud_v2_workspace_mcp_servers (
  workspace_id uuid PRIMARY KEY REFERENCES cloud_v2_workspaces(id) ON DELETE CASCADE,
  delivered uuid[] NOT NULL DEFAULT '{}',
  kept uuid[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE cloud_v2_workspace_mcp_servers ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_workspace_mcp_servers FORCE ROW LEVEL SECURITY;
CREATE POLICY cloud_v2_workspace_mcp_servers_system ON cloud_v2_workspace_mcp_servers FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_v2_workspace_mcp_servers TO zeros_app;
