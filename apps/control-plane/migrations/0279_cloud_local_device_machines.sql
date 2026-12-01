-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- machine_id: the desktop's per-account hash of its hardware UUID, so the
-- installs of one Mac (channels, instances) list as one machine. NULL from
-- desktops that predate it. online_until: an open device stream's lease, kept
-- for every registration, unlike reachable_until which only connected Macs keep.
ALTER TABLE local_command_devices
  ADD COLUMN machine_id text CHECK (machine_id ~ '^[0-9a-f]{64}$'),
  ADD COLUMN online_until timestamptz;
