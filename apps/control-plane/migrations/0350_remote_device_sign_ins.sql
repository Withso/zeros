-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- The sign-in that last registered a device. When its person signs that device out from another one, the device is removed
-- from every computer with it, and pairs again. Signing out on the device itself removes nothing. Null for a device
-- registered before this, until it registers again.
ALTER TABLE remote_machine_devices
  ADD COLUMN provider_session_id text CHECK (char_length(provider_session_id) BETWEEN 1 AND 512);
