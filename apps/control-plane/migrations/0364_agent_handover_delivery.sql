-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- When a computer last spoke of a piece of work, and since when it has been asking without a gap. Work that it spoke of
-- only before the gap is asked about by its number.
ALTER TABLE agent_handovers ADD COLUMN reported_at timestamptz;
ALTER TABLE agent_handover_computers ADD COLUMN back_at timestamptz NOT NULL DEFAULT clock_timestamp();

-- Wakes the streams of the person's apps when a question opens, is answered, or closes, as notify_machine_command_apps does.
CREATE FUNCTION notify_agent_handover_apps() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_notify('zeros_local_commands', json_build_object('userId',d.user_id,'deviceId',d.device_id)::text)
    FROM public.local_command_devices d WHERE d.user_id=NEW.user_id AND d.machine_ref IS NULL AND d.revoked_at IS NULL;
  RETURN NULL;
END;
$$;
CREATE TRIGGER agent_handover_question_changed AFTER UPDATE ON agent_handovers
  FOR EACH ROW WHEN ((NEW.state='asking' OR OLD.state='asking') AND ROW(NEW.state,NEW.challenge,NEW.answer,NEW.refused_answers,NEW.stop_requested_at)
    IS DISTINCT FROM ROW(OLD.state,OLD.challenge,OLD.answer,OLD.refused_answers,OLD.stop_requested_at))
  EXECUTE FUNCTION notify_agent_handover_apps();
