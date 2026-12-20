-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- file-link-v1 (CLOUD_V2_FILE_LINKS, Dev previews only): one person's one-way link copying up to 100 text files from one
-- personal workspace (or one repository of it) to another. Passes run only while both workspaces run and never wake
-- either. Only digests are kept, never content. A repository is named by position, GitHub id and folder together; a
-- single-repository workspace names none. Deleting the person, the organization or either workspace deletes the link.
CREATE TABLE cloud_v2_file_links (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  creator_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_workspace_id uuid NOT NULL REFERENCES cloud_v2_workspaces(id) ON DELETE CASCADE,
  source_position smallint CHECK (source_position BETWEEN 0 AND 9),
  source_repository_id bigint CHECK (source_repository_id > 0),
  source_folder text CHECK (source_folder ~ '^[A-Za-z0-9_.-]{1,100}$' AND source_folder NOT IN ('.','..','.git')),
  destination_workspace_id uuid NOT NULL REFERENCES cloud_v2_workspaces(id) ON DELETE CASCADE,
  destination_position smallint CHECK (destination_position BETWEEN 0 AND 9),
  destination_repository_id bigint CHECK (destination_repository_id > 0),
  destination_folder text CHECK (destination_folder ~ '^[A-Za-z0-9_.-]{1,100}$' AND destination_folder NOT IN ('.','..','.git')),
  -- What a path's destination key is: the repository position, or -1 for a single-repository workspace.
  destination_key smallint GENERATED ALWAYS AS (coalesce(destination_position, -1)) STORED,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused','stopped')),
  stop_code text CHECK (stop_code IN ('conflict','missing_file','not_text','too_large','unsupported_file','access_changed','repository_changed','worker_error')),
  stop_path text CHECK (char_length(stop_path) BETWEEN 1 AND 512),
  -- Stored only by a pass; a stopped workspace's waiting is read from the workspace itself.
  waiting text CHECK (waiting IN ('worker_unsupported','git_busy')),
  -- Consecutive passes the worker answered with an error; a third stops the link (worker_error).
  failures smallint NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 3),
  next_pass_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- The pass that holds the link until lease_until; every write of a pass names it.
  pass_id uuid,
  lease_until timestamptz,
  last_pass_at timestamptz,
  -- A pass that ran out of its byte bound: the last path it finished, where the next pass starts.
  pass_cursor text CHECK (char_length(pass_cursor) BETWEEN 1 AND 512),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((source_position IS NULL) = (source_repository_id IS NULL) AND (source_position IS NULL) = (source_folder IS NULL)),
  CHECK ((destination_position IS NULL) = (destination_repository_id IS NULL) AND (destination_position IS NULL) = (destination_folder IS NULL)),
  CHECK (source_workspace_id <> destination_workspace_id OR source_position IS DISTINCT FROM destination_position),
  CHECK ((state = 'stopped') = (stop_code IS NOT NULL) AND (stop_path IS NULL OR stop_code IS NOT NULL)),
  CHECK ((pass_id IS NULL) = (lease_until IS NULL)),
  UNIQUE (id, destination_workspace_id, destination_key)
);
-- One link per source, destination and repositories: more paths go into the existing link.
CREATE UNIQUE INDEX cloud_v2_file_links_pair ON cloud_v2_file_links (creator_user_id, source_workspace_id, coalesce(source_position, -1),
  destination_workspace_id, destination_key);
CREATE INDEX cloud_v2_file_links_due ON cloud_v2_file_links (next_pass_at) WHERE state = 'active';
CREATE INDEX cloud_v2_file_links_leased ON cloud_v2_file_links (creator_user_id) WHERE pass_id IS NOT NULL;
CREATE INDEX cloud_v2_file_links_source ON cloud_v2_file_links (source_workspace_id);
CREATE INDEX cloud_v2_file_links_destination ON cloud_v2_file_links (destination_workspace_id);
CREATE INDEX cloud_v2_file_links_org ON cloud_v2_file_links (org_id);

-- A link's paths. `writing`: an active or paused link holds this destination path, and no other link may write it.
-- confirmed_sha256: the text the destination held at the last pass that saw source and destination equal.
-- sending_sha256: the text of a write whose reply has not arrived; a destination holding it is ours.
CREATE TABLE cloud_v2_file_link_paths (
  link_id uuid NOT NULL,
  path text NOT NULL CHECK (char_length(path) BETWEEN 1 AND 512
    AND path ~ '^[a-zA-Z0-9_][a-zA-Z0-9 _.-]{0,119}(/[a-zA-Z0-9_][a-zA-Z0-9 _.-]{0,119})*$' AND path !~ '[ .](/|$)'),
  destination_workspace_id uuid NOT NULL,
  destination_key smallint NOT NULL,
  writing boolean NOT NULL DEFAULT true,
  confirmed_sha256 bytea CHECK (octet_length(confirmed_sha256) = 32),
  sending_sha256 bytea CHECK (octet_length(sending_sha256) = 32),
  PRIMARY KEY (link_id, path),
  FOREIGN KEY (link_id, destination_workspace_id, destination_key)
    REFERENCES cloud_v2_file_links (id, destination_workspace_id, destination_key) ON DELETE CASCADE
);
CREATE UNIQUE INDEX cloud_v2_file_link_paths_destination ON cloud_v2_file_link_paths (destination_workspace_id, destination_key, path) WHERE writing;

ALTER TABLE cloud_v2_file_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_file_links FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_file_links USING (app_is_system()) WITH CHECK (app_is_system());
ALTER TABLE cloud_v2_file_link_paths ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_file_link_paths FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_file_link_paths USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_v2_file_links, cloud_v2_file_link_paths TO zeros_app;
