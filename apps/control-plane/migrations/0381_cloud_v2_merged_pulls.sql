-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Match the first repository's name observation time. A checkout update
-- alone cannot establish which verified name is newer after a transfer.
ALTER TABLE cloud_v2_github_workspace_repositories ADD COLUMN repository_observed_at timestamptz;

CREATE TABLE cloud_v2_merged_pulls (
  workspace_id uuid NOT NULL REFERENCES cloud_v2_workspaces(id) ON DELETE CASCADE,
  repository_id bigint NOT NULL CHECK (repository_id > 0),
  repository text NOT NULL CHECK (char_length(repository) BETWEEN 3 AND 201),
  pr_number integer NOT NULL CHECK (pr_number > 0),
  merged_at timestamptz NOT NULL,
  head_sha text NOT NULL CHECK (head_sha ~ '^[a-f0-9]{40}$'),
  PRIMARY KEY (workspace_id, repository_id, pr_number)
);
ALTER TABLE cloud_v2_merged_pulls ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_merged_pulls FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_merged_pulls USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, DELETE ON cloud_v2_merged_pulls TO zeros_app;
