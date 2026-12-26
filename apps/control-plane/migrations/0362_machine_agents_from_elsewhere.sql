-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Whether agents on other machines and in Cloud may hand work to agents on an organization's computer. Only one that reads
-- format 3 of its directory is told, and only when it is off.
ALTER TABLE remote_machines ADD COLUMN agents_from_elsewhere boolean NOT NULL DEFAULT true;
CREATE TRIGGER remote_machine_elsewhere_changed AFTER UPDATE OF agents_from_elsewhere ON remote_machines
  FOR EACH ROW EXECUTE FUNCTION notify_remote_machine();
