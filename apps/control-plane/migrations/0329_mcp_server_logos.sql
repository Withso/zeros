-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A logo the person chose for a Zeros MCP server (Cust-MCP-Add-flows #2:
-- "You can change it."), shown in place of the one Zeros finds for it, until
-- Reset. The desktop draws the picked image into a small PNG; it is kept as a
-- data URL, and the API also checks the PNG header and its size. It lives
-- beside the server, never in organization_extensions: writing that table
-- ends running cloud turns, and a logo changes nothing a turn runs. Whoever
-- can edit the server sets it (its owner, or an admin for a shared server).
-- New table and column only; nothing existing is rewritten.
CREATE TABLE organization_mcp_logos (
  extension_id uuid PRIMARY KEY REFERENCES organization_extensions(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  logo text NOT NULL CHECK (length(logo) <= 32768 AND logo ~ '^data:image/png;base64,[A-Za-z0-9+/]+={0,2}$'),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE organization_mcp_logos ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_logos FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_logos_system ON organization_mcp_logos FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON organization_mcp_logos TO zeros_app;

-- Remove keeps the logo for Undo (0316). Triggers do it, as in 0328, so a
-- replica released before this keeps it too.
ALTER TABLE organization_mcp_removed ADD COLUMN logo text;

CREATE FUNCTION organization_mcp_removed_logo() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.logo IS NULL THEN
    NEW.logo := (SELECT l.logo FROM organization_mcp_logos l WHERE l.extension_id = NEW.id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER organization_mcp_removed_logo BEFORE INSERT ON organization_mcp_removed
  FOR EACH ROW EXECUTE FUNCTION organization_mcp_removed_logo();

-- Undo: when a snapshot goes while the server it holds is live again, the
-- logo comes back. Only a restore brings back that very server: its creation
-- time, at the revision after the snapshot's. A server added again under the
-- same id is another server, so a purge or a later removal of the old
-- snapshot never gives it the old logo, and a Reset stays.
CREATE FUNCTION organization_mcp_restored_logo() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM organization_extensions e WHERE e.id = OLD.id AND e.org_id = OLD.org_id
      AND e.owner_user_id IS NOT DISTINCT FROM OLD.owner_user_id
      AND e.created_at = (OLD.server->>'created_at')::timestamptz
      AND e.revision = (OLD.server->>'revision')::int + 1) THEN
    INSERT INTO organization_mcp_logos(extension_id,org_id,logo) VALUES (OLD.id, OLD.org_id, OLD.logo)
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER organization_mcp_restored_logo BEFORE DELETE ON organization_mcp_removed
  FOR EACH ROW WHEN (OLD.logo IS NOT NULL) EXECUTE FUNCTION organization_mcp_restored_logo();
