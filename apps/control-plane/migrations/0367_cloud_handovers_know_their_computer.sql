-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- The computer from which an agent handed work to Cloud. Only that one can follow the work or stop it. None on work from before.
ALTER TABLE cloud_v2_prompt_outbox ADD COLUMN sender_computer_id uuid;
