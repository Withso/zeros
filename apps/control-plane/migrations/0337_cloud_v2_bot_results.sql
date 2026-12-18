-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

ALTER TABLE cloud_v2_bot_turns ADD COLUMN results jsonb;
ALTER TABLE cloud_v2_bot_turns ADD CONSTRAINT bot_results
  CHECK (results IS NULL OR (reply IS NOT NULL AND jsonb_typeof(results)='array'
    AND jsonb_array_length(results)<=10 AND octet_length(results::text)<=32768)) NOT VALID;

-- Notify only a private key. Readers recheck ownership and read the committed state.
CREATE FUNCTION cloud_v2_bot_activity_hint() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='cloud_v2_workspaces' THEN
    PERFORM pg_notify('zeros_cloud_v2_bot_activity', NEW.bot_parent->>'id');
  ELSIF TG_TABLE_NAME='cloud_v2_bots' THEN
    PERFORM pg_notify('zeros_cloud_v2_bot_activity', coalesce(NEW.id,OLD.id)::text);
  ELSE
    PERFORM pg_notify('zeros_cloud_v2_bot_activity', coalesce(NEW.bot_id,OLD.bot_id)::text);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER bot_profile_change AFTER UPDATE OR DELETE ON cloud_v2_bots
  FOR EACH ROW EXECUTE FUNCTION cloud_v2_bot_activity_hint();
CREATE TRIGGER bot_message_change AFTER INSERT OR UPDATE ON cloud_v2_bot_turns
  FOR EACH ROW EXECUTE FUNCTION cloud_v2_bot_activity_hint();
CREATE TRIGGER bot_queue_change AFTER INSERT OR UPDATE OR DELETE ON cloud_v2_bot_queue
  FOR EACH ROW EXECUTE FUNCTION cloud_v2_bot_activity_hint();
-- BEFORE triggers can also change the state or recovery options.
CREATE TRIGGER bot_machine_change AFTER UPDATE ON cloud_v2_workspaces
  FOR EACH ROW WHEN (NEW.bot_parent IS NOT NULL AND (
    NEW.state IS DISTINCT FROM OLD.state OR NEW.archived_at IS DISTINCT FROM OLD.archived_at OR
    (NEW.state = 'failed' AND
      (NEW.error_code, NEW.running_at, NEW.stopped_at, NEW.boat_sandbox_id, NEW.checkpoint_object)
      IS DISTINCT FROM
      (OLD.error_code, OLD.running_at, OLD.stopped_at, OLD.boat_sandbox_id, OLD.checkpoint_object))))
  EXECUTE FUNCTION cloud_v2_bot_activity_hint();
