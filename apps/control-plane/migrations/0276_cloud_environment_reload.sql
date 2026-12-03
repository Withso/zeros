-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

ALTER TABLE cloud_workspace_environment_pins ADD COLUMN has_overrides boolean;

-- Boot pins stay immutable for workers that cannot reload and for seed recovery.
-- The current pin includes an explicit empty selection when defaults are cleared.
CREATE TABLE cloud_workspace_environment_current_pins (
  workspace_id uuid NOT NULL,
  source_repository text NOT NULL,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  repository_id bigint NOT NULL,
  update_id uuid NOT NULL,
  version_id uuid,
  PRIMARY KEY (workspace_id, source_repository),
  FOREIGN KEY (workspace_id, source_repository)
    REFERENCES cloud_v2_github_sources(workspace_id, source_repository) ON DELETE CASCADE,
  -- A previous release can prune versions referenced only by these current pins.
  FOREIGN KEY (org_id, owner_user_id, repository_id, version_id)
    REFERENCES cloud_environment_versions(org_id, owner_user_id, repository_id, id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX cloud_workspace_environment_current_version
  ON cloud_workspace_environment_current_pins (version_id) WHERE version_id IS NOT NULL;
ALTER TABLE cloud_workspace_environment_current_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_workspace_environment_current_pins FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_workspace_environment_current_pins USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_workspace_environment_current_pins TO zeros_app;
