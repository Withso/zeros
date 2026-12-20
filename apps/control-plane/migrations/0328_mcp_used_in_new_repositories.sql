-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Used in "New repositories" (Cust-MCP-Repos #1): whoever can edit a server
-- chooses whether it is used in repositories nobody has chosen for yet. With
-- no row in organization_mcp_new_repositories_off (the default, as before) a
-- server is used in every repository unless an exclusion (0312) leaves one
-- out. With a row, it is used only in the repositories an inclusion names,
-- and an exclusion still wins. New tables and columns only; nothing existing
-- is rewritten. A replica released before this reads neither table, so during
-- a rolling deploy it runs such a server in a repository added later until
-- the deploy finishes; exclusions apply on every replica.
CREATE TABLE organization_mcp_new_repositories_off (
  extension_id uuid PRIMARY KEY REFERENCES organization_extensions(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- The repositories a server is used in while new repositories are off, keyed
-- as exclusions are: by GitHub ID when known, otherwise by name.
CREATE TABLE organization_mcp_repository_inclusions (
  extension_id uuid NOT NULL REFERENCES organization_extensions(id) ON DELETE CASCADE,
  repository text NOT NULL CHECK (repository = lower(repository) AND length(repository) BETWEEN 3 AND 255),
  repository_id bigint CHECK (repository_id > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX organization_mcp_repository_inclusions_id ON organization_mcp_repository_inclusions (extension_id, repository_id)
  WHERE repository_id IS NOT NULL;
CREATE UNIQUE INDEX organization_mcp_repository_inclusions_name ON organization_mcp_repository_inclusions (extension_id, repository)
  WHERE repository_id IS NULL;
CREATE INDEX organization_mcp_repository_inclusions_repository ON organization_mcp_repository_inclusions (extension_id, repository);

ALTER TABLE organization_mcp_new_repositories_off ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_new_repositories_off FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_new_repositories_off_system ON organization_mcp_new_repositories_off FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
ALTER TABLE organization_mcp_repository_inclusions ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_repository_inclusions FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_repository_inclusions_system ON organization_mcp_repository_inclusions FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON organization_mcp_new_repositories_off, organization_mcp_repository_inclusions TO zeros_app;

-- Remove keeps both choices for Undo (0316), beside the exclusions.
ALTER TABLE organization_mcp_removed
  ADD COLUMN inclusions jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(inclusions) = 'array'),
  ADD COLUMN new_repositories_off boolean NOT NULL DEFAULT false;

-- A replica released before this release removes and restores without the
-- new columns. As in 0326, triggers do the missing half in the same
-- statement; this release's Remove and Undo already write them, and then the
-- triggers change nothing.
CREATE FUNCTION organization_mcp_removed_used_in() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.inclusions = '[]'::jsonb THEN
    NEW.inclusions := coalesce((SELECT jsonb_agg(to_jsonb(i)) FROM organization_mcp_repository_inclusions i
      WHERE i.extension_id = NEW.id), '[]'::jsonb);
  END IF;
  NEW.new_repositories_off := NEW.new_repositories_off
    OR EXISTS(SELECT 1 FROM organization_mcp_new_repositories_off n WHERE n.extension_id = NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER organization_mcp_removed_used_in BEFORE INSERT ON organization_mcp_removed
  FOR EACH ROW EXECUTE FUNCTION organization_mcp_removed_used_in();

-- Undo: when a snapshot goes while its server is live again under the same
-- owner (a restore; a purge leaves no server), the choices come back unless
-- they already have.
CREATE FUNCTION organization_mcp_restored_used_in() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM organization_extensions e WHERE e.id = OLD.id AND e.org_id = OLD.org_id
      AND e.owner_user_id IS NOT DISTINCT FROM OLD.owner_user_id) THEN
    IF OLD.new_repositories_off THEN
      INSERT INTO organization_mcp_new_repositories_off(extension_id) VALUES (OLD.id) ON CONFLICT DO NOTHING;
    END IF;
    INSERT INTO organization_mcp_repository_inclusions(extension_id,repository,repository_id,created_at)
      SELECT OLD.id,r.repository,r.repository_id,coalesce(r.created_at,clock_timestamp())
      FROM jsonb_populate_recordset(NULL::organization_mcp_repository_inclusions, OLD.inclusions) r
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER organization_mcp_restored_used_in BEFORE DELETE ON organization_mcp_removed
  FOR EACH ROW WHEN (OLD.new_repositories_off OR OLD.inclusions <> '[]'::jsonb) EXECUTE FUNCTION organization_mcp_restored_used_in();
