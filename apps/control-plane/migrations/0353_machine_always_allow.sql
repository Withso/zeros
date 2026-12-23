-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- What a paired machine last said of its own Always allow. The machine alone decides it; this is only shown.
ALTER TABLE cloud_v2_device_machines ADD COLUMN always_allow boolean NOT NULL DEFAULT false;
-- When the person asked it to ask each time again. Cleared once the machine says it does.
ALTER TABLE cloud_v2_device_machines ADD COLUMN ask_each_time_at timestamptz;

-- Wakes the streams of the person's apps when a command of one of their paired machines starts or stops waiting for an answer.
CREATE FUNCTION notify_machine_command_apps() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_notify('zeros_local_commands', json_build_object('userId',d.user_id,'deviceId',d.device_id)::text)
    FROM public.local_command_devices d WHERE d.user_id=NEW.sender_user_id AND d.machine_ref IS NULL AND d.revoked_at IS NULL;
  RETURN NEW;
END;
$$;
CREATE TRIGGER local_command_machine_apps AFTER UPDATE OF phase,device_challenge,approval_decision ON local_command_requests
  FOR EACH ROW WHEN (NEW.target_kind='machine' AND (NEW.phase IS DISTINCT FROM OLD.phase OR NEW.device_challenge IS DISTINCT FROM OLD.device_challenge
    OR NEW.approval_decision IS DISTINCT FROM OLD.approval_decision))
  EXECUTE FUNCTION notify_machine_command_apps();
