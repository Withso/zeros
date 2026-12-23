-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A command for another Cloud workspace (target_kind 'workspace', CLOUD_V2_WORKSPACE_COMMANDS). Between the person's yes
-- and its start it is 'claimed' without started_at, and run_deadline ends the waking; from its start, the command.
-- No foreign key: the receipt outlives its target, and a missing target fails closed.
ALTER TABLE local_command_requests
  ADD COLUMN target_workspace_id uuid,
  ADD COLUMN approved_at timestamptz,
  ADD COLUMN approved_device_id uuid,
  ADD COLUMN approved_digest text,
  ADD COLUMN started_at timestamptz,
  ADD COLUMN start_id uuid,
  ADD COLUMN target_boot_id uuid,
  ADD CONSTRAINT local_command_requests_workspace_target CHECK (target_workspace_id IS NULL OR target_kind='workspace') NOT VALID,
  ADD CONSTRAINT local_command_requests_workspace_approval CHECK (target_kind<>'workspace' OR phase<>'claimed'
    OR (approved_at IS NOT NULL AND approved_device_id IS NOT NULL AND approved_digest ~ '^[0-9a-f]{64}$')) NOT VALID,
  ADD CONSTRAINT local_command_requests_workspace_start CHECK ((started_at IS NULL) = (start_id IS NULL) AND (started_at IS NULL) = (target_boot_id IS NULL)
    AND (started_at IS NULL OR approved_at IS NOT NULL)) NOT VALID;
-- zeros-expand-exception: widen-check An open workspace command has a target workspace where every other one has a target device
ALTER TABLE local_command_requests
  DROP CONSTRAINT local_command_requests_check1,
  ADD CONSTRAINT local_command_requests_open_target CHECK (phase='terminal' OR (sender_user_id IS NOT NULL AND message_sequence IS NOT NULL
    AND chat_epoch IS NOT NULL AND binding_generation IS NOT NULL AND (target_kind='workspace' AND target_workspace_id IS NOT NULL
      OR target_kind<>'workspace' AND target_device_id IS NOT NULL AND target_registration_id IS NOT NULL AND target_instance_id IS NOT NULL))) NOT VALID;
CREATE INDEX local_command_requests_target_workspace ON local_command_requests(target_workspace_id,claimed_at)
  WHERE target_workspace_id IS NOT NULL AND phase IN ('pending','claimed');

-- The registration of an app that shows these questions, as reason_instance_id: a new registration must say so again.
ALTER TABLE local_command_devices ADD COLUMN workspace_commands_instance_id uuid;
-- The boots of workers that run them, as local_command_boot_ids.
ALTER TABLE cloud_v2_workspaces ADD COLUMN workspace_command_boot_ids uuid[] NOT NULL DEFAULT '{}'::uuid[] CHECK (cardinality(workspace_command_boot_ids) <= 2);

CREATE TRIGGER local_command_workspace_apps_new AFTER INSERT ON local_command_requests
  FOR EACH ROW WHEN (NEW.target_kind='workspace') EXECUTE FUNCTION notify_machine_command_apps();
CREATE TRIGGER local_command_workspace_apps AFTER UPDATE OF phase ON local_command_requests
  FOR EACH ROW WHEN (NEW.target_kind='workspace' AND NEW.phase IS DISTINCT FROM OLD.phase) EXECUTE FUNCTION notify_machine_command_apps();
