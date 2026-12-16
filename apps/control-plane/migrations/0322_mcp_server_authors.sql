-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Who added an MCP server, and who removed one, for the server drawer's
-- Source line ("Shared by Ravi (admin) · 3 Dec", "Removed by Ravi (admin)").
-- Nullable columns only, filled when a row is inserted: existing rows are
-- never rewritten, since any UPDATE of organization_extensions ends running
-- cloud turns (execution_mcp_definition_fence). No foreign key either: a
-- deleted user would set it NULL with an UPDATE. A reader joins users and
-- shows nothing for an author who is gone; NULL means added before this
-- migration.
ALTER TABLE organization_extensions ADD COLUMN created_by uuid;
ALTER TABLE organization_mcp_removed ADD COLUMN removed_by uuid;
