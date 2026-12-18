-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A mirror receives a workspace snapshot. Even during a mixed-version
-- rollout it cannot acquire a command or presence lease.
ALTER TABLE local_command_devices
  ADD COLUMN cli_mirror_workspace_id uuid,
  ADD CONSTRAINT cli_mirror_passive CHECK (
    cli_mirror_workspace_id IS NULL OR
    (reachable_until IS NULL AND online_until IS NULL AND presence_process_id IS NULL
      AND presence_stream_id IS NULL AND liveness_instance_id IS NULL AND reason_instance_id IS NULL)
  ) NOT VALID;
