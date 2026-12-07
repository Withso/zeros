-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- direct-grant-life-v1: the boots that keep a terminal or read socket for its grant's `life` claim. Kept like
-- read_boot_ids: the current boot and an authenticated runtime-adoption candidate; an old control plane's new boot
-- never inherits it.
ALTER TABLE cloud_v2_workspaces
  ADD COLUMN grant_life_boot_ids uuid[] NOT NULL DEFAULT '{}'::uuid[]
    CHECK (cardinality(grant_life_boot_ids) <= 2);
