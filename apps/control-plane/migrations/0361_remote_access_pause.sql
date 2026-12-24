-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- The one switch that ends connections between computers for everybody, and lets them begin again. It removes nothing:
-- computers, pairings and linked files stand still until it opens. One row, with who last pressed it, when and why.
CREATE TABLE remote_access_pause (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  paused boolean NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reason text CHECK (char_length(reason) BETWEEN 1 AND 200)
);
CREATE INDEX remote_access_pause_changed_by ON remote_access_pause (changed_by) WHERE changed_by IS NOT NULL;
ALTER TABLE remote_access_pause ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_access_pause FORCE ROW LEVEL SECURITY;
-- Whoever asks whether it is paused gets the true answer, in any transaction.
CREATE POLICY read_all ON remote_access_pause FOR SELECT USING (true);
CREATE POLICY system_only ON remote_access_pause USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON remote_access_pause TO zeros_app;

-- Paused by the row, or by this server's own setting (REMOTE_MACHINES_ENABLED=paused).
CREATE FUNCTION remote_access_paused() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce(current_setting('app.remote_access_paused', true), '') = '1'
    OR EXISTS (SELECT 1 FROM public.remote_access_pause WHERE paused)
$$;
GRANT EXECUTE ON FUNCTION remote_access_paused() TO zeros_app;

-- Wakes every computer that waits for its directory, and every paired computer's stream.
CREATE FUNCTION notify_remote_access_pause() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_notify('zeros_remote_machine', id::text) FROM public.remote_machines WHERE released_at IS NULL;
  PERFORM pg_notify('zeros_local_commands', json_build_object('userId', user_id, 'deviceId', device_id)::text)
    FROM public.local_command_devices WHERE machine_ref IS NOT NULL AND revoked_at IS NULL;
  RETURN NULL;
END;
$$;
CREATE TRIGGER remote_access_pause_changed AFTER INSERT OR UPDATE ON remote_access_pause
  FOR EACH ROW EXECUTE FUNCTION notify_remote_access_pause();
