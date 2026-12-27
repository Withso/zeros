-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- When a person last stopped or archived this workspace, from any device. An idle stop and one that the server makes
-- don't count. A message that Zeros sends by itself names the last one it knew, and is refused after a newer one.
ALTER TABLE cloud_v2_workspaces ADD COLUMN person_stopped_at timestamptz;
