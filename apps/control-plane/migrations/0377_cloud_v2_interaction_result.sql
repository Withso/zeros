-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

ALTER TABLE cloud_v2_messages ADD COLUMN interaction_result jsonb;
