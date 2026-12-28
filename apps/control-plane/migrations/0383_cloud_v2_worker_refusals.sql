-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Only the last configuration refusal of the currently bound boot.
ALTER TABLE cloud_v2_workspaces
  ADD COLUMN worker_refusal_code text,
  ADD COLUMN worker_refused_at timestamptz;
