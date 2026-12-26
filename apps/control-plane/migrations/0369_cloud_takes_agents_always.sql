-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- The projects in Cloud in which a person lets agents on their own computer start work without a question. A choice goes with
-- its project, with the membership and with the account. It opens nothing by itself: whoever starts work is checked each time.
CREATE TABLE cloud_agent_always (
  user_id uuid NOT NULL,
  project_id uuid NOT NULL REFERENCES cloud_projects(id) ON DELETE CASCADE,
  org_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, project_id),
  FOREIGN KEY (org_id, user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX cloud_agent_always_project ON cloud_agent_always(project_id);
CREATE INDEX cloud_agent_always_member ON cloud_agent_always(org_id, user_id);
ALTER TABLE cloud_agent_always ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_agent_always FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_agent_always USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_agent_always TO zeros_app;
