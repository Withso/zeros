-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- An organization's shared icon for one cloud repository, set by an owner or admin. Members see it unless they
-- choose their own on their Mac. The name is the repository's at the time it was set, for desktops to match by.
CREATE TABLE cloud_repository_icons (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  repository_id bigint NOT NULL,
  repository_name text NOT NULL CHECK (length(repository_name) BETWEEN 3 AND 201),
  icon jsonb NOT NULL CHECK (jsonb_typeof(icon) = 'object'),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, repository_id)
);
ALTER TABLE cloud_repository_icons ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_repository_icons FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_repository_icons USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_repository_icons TO zeros_app;
