-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

ALTER TABLE cloud_v2_prompt_outbox ADD COLUMN model_overloaded boolean;
