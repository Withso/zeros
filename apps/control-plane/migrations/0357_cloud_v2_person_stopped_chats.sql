-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A chat that a person stopped. No agent can send to it until a person writes there again. An agent's own stop of a chat,
-- and one that the machine makes by itself, don't count.
ALTER TABLE cloud_v2_prompt_chats ADD COLUMN stopped_by_person boolean NOT NULL DEFAULT false;
