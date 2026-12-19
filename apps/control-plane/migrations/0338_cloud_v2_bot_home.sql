-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- zeros-expand-exception: bot-home A project-free parent has an empty scope. Existing scopes stay immutable and non-empty.
ALTER TABLE cloud_v2_bots
  ALTER COLUMN project_id DROP NOT NULL,
  DROP CONSTRAINT cloud_v2_bots_repositories_check,
  ADD CONSTRAINT cloud_v2_bot_scope CHECK (
    jsonb_typeof(repositories)='array' AND
    ((project_id IS NULL AND repositories='[]'::jsonb)
      OR (project_id IS NOT NULL AND jsonb_array_length(repositories) BETWEEN 1 AND 10))
  ) NOT VALID;

ALTER TABLE cloud_v2_bot_turns ADD COLUMN source_reads jsonb;

-- A repository-free home has no first checkout to mirror.
-- zeros-expand-exception: bot-mirror Keep the repository mirror unchanged for every workspace with a checkout.
CREATE OR REPLACE FUNCTION cloud_v2_first_repository_inserted() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO cloud_v2_workspace_repositories (workspace_id, position, repository, branch, base_branch, base_commit, setup_status)
  SELECT id, 0, repository, branch, base_branch, base_commit, setup_status FROM inserted_workspaces
  WHERE (bot_parent @> '{"projectless":true}') IS NOT TRUE
  ON CONFLICT (workspace_id, position) DO NOTHING;
  RETURN NULL;
END $$;

-- zeros-expand-exception: bot-mirror Keep the repository mirror unchanged for every workspace with a checkout.
CREATE OR REPLACE FUNCTION cloud_v2_first_repository() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.bot_parent @> '{"projectless":true}' THEN RETURN NULL; END IF;
  INSERT INTO cloud_v2_workspace_repositories (workspace_id, position, repository, branch, base_branch, base_commit, setup_status)
  VALUES (NEW.id, 0, NEW.repository, NEW.branch, NEW.base_branch, NEW.base_commit, NEW.setup_status)
  ON CONFLICT (workspace_id, position) DO UPDATE SET repository = EXCLUDED.repository, branch = EXCLUDED.branch,
    base_branch = EXCLUDED.base_branch, base_commit = EXCLUDED.base_commit, setup_status = EXCLUDED.setup_status;
  RETURN NULL;
END $$;
