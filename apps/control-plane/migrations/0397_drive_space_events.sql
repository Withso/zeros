-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A Drive can outlive every grant. Keep its last bin transition independently
-- and give each delivery its own id so a late ack cannot erase a restore.
CREATE TABLE drive_space_events (
  drive_id uuid PRIMARY KEY,
  id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  revision bigint NOT NULL,
  binned boolean NOT NULL,
  due_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX drive_space_due ON drive_space_events(due_at);
ALTER TABLE drive_space_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE drive_space_events FORCE ROW LEVEL SECURITY;
CREATE POLICY drive_space_system ON drive_space_events USING (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON drive_space_events TO zeros_app;

CREATE FUNCTION queue_drive_space() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO drive_space_events(drive_id,org_id,revision,binned)
    VALUES(NEW.id,NEW.org_id,nextval('drive_revision'),NEW.deleted_at IS NOT NULL)
    ON CONFLICT (drive_id) DO UPDATE SET id=excluded.id,revision=excluded.revision,
      binned=excluded.binned,due_at=excluded.due_at;
  PERFORM pg_notify('zeros_drive_removal','');
  RETURN NULL;
END;
$$;
CREATE TRIGGER queue_drive_space AFTER UPDATE ON drives
  FOR EACH ROW WHEN ((OLD.deleted_at IS NULL) <> (NEW.deleted_at IS NULL))
  EXECUTE FUNCTION queue_drive_space();
