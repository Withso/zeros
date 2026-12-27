-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Only a person's authenticated chat Stop identifies them. Older or unattributed cancellations stay unknown.
ALTER TABLE cloud_v2_prompt_outbox ADD COLUMN stopped_by_user_id uuid;
