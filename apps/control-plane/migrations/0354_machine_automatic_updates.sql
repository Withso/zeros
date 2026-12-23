-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Whether a computer installs new versions of Zeros by itself. Only one that reads format 2 of its directory is told, and
-- only when it is off.
ALTER TABLE remote_machines ADD COLUMN automatic_updates boolean NOT NULL DEFAULT true;
CREATE TRIGGER remote_machine_updates_changed AFTER UPDATE OF automatic_updates ON remote_machines
  FOR EACH ROW EXECUTE FUNCTION notify_remote_machine();
