-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- The last connection check of a saved Zeros MCP server, per member: what the
-- list shows for a server without sign-in ("12 tools", "Couldn't reach the
-- server") instead of "Needs connection". A check of the saved definition at
-- `revision` writes it; a check of an older revision is not read. It lives
-- beside the server, never in organization_extensions: writing that table ends
-- running cloud turns. Tool names are never kept, only their count.
CREATE TABLE organization_mcp_checks (
  extension_id uuid NOT NULL REFERENCES organization_extensions(id) ON DELETE CASCADE,
  org_id uuid NOT NULL,
  user_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  status text NOT NULL CHECK (status IN ('connected','needs-auth','failed')),
  failed_stage text CHECK (failed_stage IN ('validation','transport','initialize','tools')),
  tool_count integer CHECK (tool_count BETWEEN 0 AND 1024),
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (extension_id, user_id),
  FOREIGN KEY (org_id, user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX organization_mcp_checks_member ON organization_mcp_checks (org_id, user_id);

ALTER TABLE organization_mcp_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_checks_system ON organization_mcp_checks FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON organization_mcp_checks TO zeros_app;
