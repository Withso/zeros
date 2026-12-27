-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

ALTER TABLE cloud_v2_messages ADD COLUMN interaction_result jsonb;

-- The removed suffix can arrive in later requests, even after a reconnect.
-- Keep only settled metadata and step identities for the replayed revision.
ALTER TABLE cloud_v2_chats ADD COLUMN interaction_replay jsonb;
