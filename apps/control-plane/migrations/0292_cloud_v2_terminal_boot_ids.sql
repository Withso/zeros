-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- direct-terminals-v1: the boots that accept a Mac's terminal grant on their own path. Kept like sync_boot_ids: the
-- current boot and an authenticated runtime-adoption candidate; an old control plane's new boot never inherits it.
ALTER TABLE cloud_v2_workspaces
  ADD COLUMN terminal_boot_ids uuid[] NOT NULL DEFAULT '{}'::uuid[]
    CHECK (cardinality(terminal_boot_ids) <= 2);
