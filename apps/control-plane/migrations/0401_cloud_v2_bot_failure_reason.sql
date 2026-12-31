-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

ALTER TABLE cloud_v2_prompt_outbox ADD COLUMN bot_failure_reason text;

-- Down after reverting readers and writers, if losing these reasons is approved:
-- ALTER TABLE cloud_v2_prompt_outbox DROP COLUMN bot_failure_reason;
