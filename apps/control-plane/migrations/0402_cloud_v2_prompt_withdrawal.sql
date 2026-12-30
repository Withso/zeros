-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A receipt outlives its payload. Retrying a withdrawal must still distinguish it from Stop.
ALTER TABLE cloud_v2_prompt_outbox ADD COLUMN withdrawn boolean NOT NULL DEFAULT false;

-- Down after reverting readers and writers:
-- ALTER TABLE cloud_v2_prompt_outbox DROP COLUMN withdrawn;
