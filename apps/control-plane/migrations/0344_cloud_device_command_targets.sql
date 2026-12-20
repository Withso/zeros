-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- What a local command request targets. Every existing row, and every row an older server writes, is a Mac's ('mac')
-- and keeps today's fences. A paired machine's request ('machine', CLOUD_V2_DEVICE_COMMANDS) names the machine whose
-- command registration it targets; its fences read the machine's workspace link (cloud_v2_machine_links), never a
-- connected-Macs row. 'workspace' is reserved for commands to another Cloud workspace (a later change).
-- No foreign key: the request outlives a revoked machine as an inert receipt, and its snapshot joins the machine, so a
-- missing machine fails closed. The checks hold for every new write; existing rows are all 'mac' with no machine, so
-- they are not rescanned under the table lock.
ALTER TABLE local_command_requests
  ADD COLUMN target_kind text NOT NULL DEFAULT 'mac',
  ADD COLUMN target_machine_id uuid,
  ADD CONSTRAINT local_command_requests_target_kind CHECK (target_kind IN ('mac','machine','workspace')) NOT VALID,
  ADD CONSTRAINT local_command_requests_machine_target CHECK (target_machine_id IS NULL OR target_kind = 'machine') NOT VALID,
  ADD CONSTRAINT local_command_requests_machine_open
    CHECK (target_kind <> 'machine' OR phase = 'terminal' OR target_machine_id IS NOT NULL) NOT VALID;

-- A machine registers for commands only with a fresh challenge this server chose, signed by the machine key, so a copy
-- of its login on another computer can neither register as the machine nor replay a registration to learn the binding
-- that receives its commands. One challenge at a time per machine; a new one replaces it. `registration_challenge_used_by`
-- is the registration request that used it: only that request may replay, and only until the challenge expires.
ALTER TABLE cloud_v2_device_machines
  ADD COLUMN registration_challenge text,
  ADD COLUMN registration_challenge_expires_at timestamptz,
  ADD COLUMN registration_challenge_used_by uuid,
  ADD CONSTRAINT cloud_v2_device_machines_challenge
    CHECK ((registration_challenge IS NULL OR registration_challenge ~ '^[A-Za-z0-9_-]{43}$')
      AND ((registration_challenge IS NULL) = (registration_challenge_expires_at IS NULL))
      AND (registration_challenge_used_by IS NULL OR registration_challenge IS NOT NULL)) NOT VALID;
