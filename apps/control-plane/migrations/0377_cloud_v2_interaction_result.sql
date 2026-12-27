-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

ALTER TABLE cloud_v2_messages ADD COLUMN interaction_result jsonb;

-- A legacy replacement can span several HTTP requests. Only its consecutive
-- frames may recover decisions from the suffix removed by its first frame.
ALTER TABLE cloud_v2_chats ADD COLUMN interaction_replay jsonb;
