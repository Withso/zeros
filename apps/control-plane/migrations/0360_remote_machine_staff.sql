-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A person's devices are in a machine's directory only while their staff role lets them connect computers, so a change of
-- it wakes every machine they are one of the people of: a security event wakes only those they own.
CREATE FUNCTION notify_remote_machines_of_person() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_notify('zeros_remote_machine', machine_id::text) FROM public.remote_machine_people WHERE user_id = NEW.id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER remote_machine_person_staff_role_changed AFTER UPDATE OF staff_role ON users
  FOR EACH ROW WHEN (OLD.staff_role IS DISTINCT FROM NEW.staff_role) EXECUTE FUNCTION notify_remote_machines_of_person();
