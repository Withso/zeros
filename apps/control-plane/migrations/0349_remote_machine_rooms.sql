-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Where a personal computer can be reached through Relay, so its owner can end that without having it. Neither the
-- room's key nor Relay's address is ever stored. It goes with the computer's record.
ALTER TABLE remote_machines ADD COLUMN room_id text, ADD COLUMN room_slot text;
ALTER TABLE remote_machines ADD CONSTRAINT remote_machines_room CHECK (
  (room_id IS NULL) = (room_slot IS NULL) AND (room_id IS NULL OR org_id IS NULL)
  AND room_id ~ '^[A-Za-z0-9_-]{22}$' AND room_slot ~ '^[A-Za-z0-9_-]{22}$') NOT VALID;
