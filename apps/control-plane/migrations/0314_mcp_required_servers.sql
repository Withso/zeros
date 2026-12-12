-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- D81: an organization admin makes a shared server required ("Members can turn
-- it off" off). A row means required: members cannot turn it off for
-- themselves, and resolve ignores their existing turn-offs (D5) while the row
-- stays. Their rows are kept, so removing this row restores each member's
-- choice. No row is the default, today's behaviour. Used in exclusions (D45)
-- still apply. Like the member choices (0312) it lives beside the server, never
-- in organization_extensions: writing that table ends running cloud turns.
CREATE TABLE organization_mcp_required (
  extension_id uuid PRIMARY KEY REFERENCES organization_extensions(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE organization_mcp_required ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_required FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_required_system ON organization_mcp_required FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON organization_mcp_required TO zeros_app;
