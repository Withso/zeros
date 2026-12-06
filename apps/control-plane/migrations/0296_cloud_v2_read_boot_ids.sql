-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- direct-reads-v1: the boots that accept a Mac's read grant on their own path. Kept like terminal_boot_ids: the
-- current boot and an authenticated runtime-adoption candidate; an old control plane's new boot never inherits it.
ALTER TABLE cloud_v2_workspaces
  ADD COLUMN read_boot_ids uuid[] NOT NULL DEFAULT '{}'::uuid[]
    CHECK (cardinality(read_boot_ids) <= 2);
