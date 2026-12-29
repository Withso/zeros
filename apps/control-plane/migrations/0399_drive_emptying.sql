-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

ALTER TABLE drives ADD COLUMN emptying_at timestamptz;

-- No foreign keys. These addresses must survive both organization cascades.
CREATE TABLE drive_emptyings (
  drive_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  step text NOT NULL DEFAULT 'close' CHECK (step IN ('close','objects','room','finish')),
  queued_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE drive_emptying_nights (night date PRIMARY KEY, paused boolean NOT NULL DEFAULT false);

-- Last night's inventory and queue order. Being seen here is not a claim.
CREATE TABLE drive_emptying_due (
  drive_id uuid PRIMARY KEY,
  position_at timestamptz NOT NULL
);
ALTER TABLE drive_emptying_due ENABLE ROW LEVEL SECURITY;
ALTER TABLE drive_emptying_due FORCE ROW LEVEL SECURITY;
CREATE POLICY drive_emptying_due_system ON drive_emptying_due USING (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON drive_emptying_due TO zeros_app;

ALTER TABLE drive_emptyings ENABLE ROW LEVEL SECURITY;
ALTER TABLE drive_emptyings FORCE ROW LEVEL SECURITY;
CREATE POLICY drive_emptyings_system ON drive_emptyings USING (app_is_system());
ALTER TABLE drive_emptying_nights ENABLE ROW LEVEL SECURITY;
ALTER TABLE drive_emptying_nights FORCE ROW LEVEL SECURITY;
CREATE POLICY drive_emptying_nights_system ON drive_emptying_nights USING (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON drive_emptyings TO zeros_app;
GRANT SELECT, INSERT, UPDATE ON drive_emptying_nights TO zeros_app;

CREATE FUNCTION keep_drive_emptying() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    INSERT INTO public.drive_emptyings(drive_id,org_id) VALUES(OLD.id,OLD.org_id)
    ON CONFLICT(drive_id) DO NOTHING;
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Drive no longer restorable' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER keep_drive_emptying BEFORE DELETE ON drives FOR EACH ROW
  WHEN (OLD.emptying_at IS NULL) EXECUTE FUNCTION keep_drive_emptying();
CREATE TRIGGER prevent_drive_restore BEFORE UPDATE ON drives FOR EACH ROW
  WHEN (OLD.emptying_at IS NOT NULL) EXECUTE FUNCTION keep_drive_emptying();
