-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- file-link-v2 (CLOUD_V2_FILE_LINKS, Dev previews only): folders beside named files, every visible name, and a reason for
-- each file that isn't copied instead of a stopped link.
CREATE TABLE cloud_v2_file_link_folders (
  link_id uuid NOT NULL,
  folder text NOT NULL CHECK (char_length(folder) BETWEEN 1 AND 512 AND folder !~ '(^|/)([.]|/|$)' AND folder !~ '[ .](/|$)' AND folder !~ '[[:cntrl:]\\]'),
  destination_workspace_id uuid NOT NULL,
  destination_key smallint NOT NULL,
  writing boolean NOT NULL DEFAULT true,
  -- Why nothing of it is copied, at the last pass that listed it.
  skipped text CHECK (skipped IN ('missing','symbolic_link','unsupported_file','too_many_files')),
  -- Names in it that a link doesn't copy, as they can be shown.
  refused text[] NOT NULL DEFAULT '{}' CHECK (cardinality(refused) <= 500),
  PRIMARY KEY (link_id, folder),
  FOREIGN KEY (link_id, destination_workspace_id, destination_key)
    REFERENCES cloud_v2_file_links (id, destination_workspace_id, destination_key) ON DELETE CASCADE
);
CREATE INDEX cloud_v2_file_link_folders_destination ON cloud_v2_file_link_folders (destination_workspace_id, destination_key) WHERE writing;
ALTER TABLE cloud_v2_file_link_folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_file_link_folders FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_file_link_folders USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_v2_file_link_folders TO zeros_app;

ALTER TABLE cloud_v2_file_link_paths
  ADD COLUMN skipped text CHECK (skipped IN ('missing','not_text','too_large','symbolic_link','unsupported_file','conflict')),
  -- The linked folder it came with; null for a file linked by its own name.
  ADD COLUMN folder text,
  -- False once its folder no longer lists it: its digest stays, so it goes on where it was when it is back.
  ADD COLUMN listed boolean NOT NULL DEFAULT true,
  ADD CONSTRAINT cloud_v2_file_link_paths_folder FOREIGN KEY (link_id, folder) REFERENCES cloud_v2_file_link_folders (link_id, folder)
    ON DELETE CASCADE;

-- zeros-expand-exception: widen-check A linked file may have any visible name
ALTER TABLE cloud_v2_file_link_paths
  DROP CONSTRAINT cloud_v2_file_link_paths_path_check,
  ADD CONSTRAINT cloud_v2_file_link_paths_path_check CHECK (char_length(path) BETWEEN 1 AND 512 AND path !~ '(^|/)([.]|/|$)' AND path !~ '[ .](/|$)' AND path !~ '[[:cntrl:]\\]');

-- Which workspace a link stopped for, or waits for.
ALTER TABLE cloud_v2_file_links
  ADD COLUMN stop_end text CHECK (stop_end IN ('source','destination')),
  ADD COLUMN waiting_end text CHECK (waiting_end IN ('source','destination'));

-- zeros-expand-exception: widen-check A link waits for a workspace that refuses instead of stopping
ALTER TABLE cloud_v2_file_links
  DROP CONSTRAINT cloud_v2_file_links_waiting_check,
  ADD CONSTRAINT cloud_v2_file_links_waiting_check CHECK (waiting IN ('worker_unsupported','git_busy','worker_error'));
