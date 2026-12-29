-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Evidence follows one immutable build. No workspace or recipe is updated on a sighting.
ALTER TABLE cloud_v2_computer_builds
  ADD COLUMN private_missing_since timestamptz,
  ADD COLUMN private_missing_reported_at timestamptz;
