-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

CREATE TABLE cloud_repository_behavior (
  org_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  repository_id bigint NOT NULL,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object'),
  PRIMARY KEY (org_id, owner_user_id, repository_id),
  FOREIGN KEY (org_id, owner_user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE
);
ALTER TABLE cloud_repository_behavior ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_repository_behavior FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_repository_behavior USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE ON cloud_repository_behavior TO zeros_app;
