-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A workspace created from a picked branch or pull request continues that existing GitHub branch under its own name:
-- the worker checks it out from origin, tracking it, and its base commit is that branch's head; base_branch is only
-- its target. False for every earlier row (each started a new branch), and a constant default needs no table rewrite.
ALTER TABLE cloud_v2_workspaces ADD COLUMN source_existing boolean NOT NULL DEFAULT false;
