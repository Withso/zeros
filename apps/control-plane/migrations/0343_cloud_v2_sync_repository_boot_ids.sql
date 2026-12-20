-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- sync-repositories-v1: the boots that check a sync grant's `repo` claim against their own repository at that
-- position, so a workspace of several repositories syncs each into its own folder. Kept like grant_life_boot_ids:
-- the current boot and an authenticated runtime-adoption candidate; an old control plane's new boot never inherits it.
ALTER TABLE cloud_v2_workspaces
  ADD COLUMN sync_repository_boot_ids uuid[] NOT NULL DEFAULT '{}'::uuid[]
    CHECK (cardinality(sync_repository_boot_ids) <= 2);
