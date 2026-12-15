-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A person's Create PR, review, fix-errors and resolve-conflicts prompts for one repository. Kept beside, not inside,
-- settings: earlier control planes and desktops parse settings strictly, and no worker reads these.
ALTER TABLE cloud_repository_behavior
  ADD COLUMN prompts jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(prompts) = 'object');
