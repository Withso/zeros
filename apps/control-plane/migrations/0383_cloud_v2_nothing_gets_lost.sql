-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

CREATE TABLE cloud_v2_kept_machines (
  workspace_id uuid NOT NULL REFERENCES cloud_v2_workspaces(id) ON DELETE CASCADE,
  sandbox_id text NOT NULL,
  reason text NOT NULL,
  kept_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  removed_at timestamptz,
  PRIMARY KEY (workspace_id, sandbox_id)
);

SELECT set_config('app.system','on',true);
INSERT INTO cloud_v2_kept_machines (workspace_id, sandbox_id, reason, kept_at)
SELECT id, lost_work_machine, 'legacy', coalesce(lost_work_since, updated_at)
FROM cloud_v2_workspaces WHERE lost_work_machine IS NOT NULL;
SELECT set_config('app.system','',true);

ALTER TABLE cloud_v2_kept_machines ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_kept_machines FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_kept_machines USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE ON cloud_v2_kept_machines TO zeros_app;

-- Only the last configuration refusal of the currently bound boot.
ALTER TABLE cloud_v2_workspaces
  ADD COLUMN worker_refusal_code text,
  ADD COLUMN worker_refused_at timestamptz;

-- Evidence outlives the workspace and organization. No references to live rows.
CREATE TABLE cloud_v2_deletion_receipts (
  operation_id text PRIMARY KEY CHECK (operation_id ~ '^bdop_[a-f0-9]{32}$'),
  sandbox_id text NOT NULL,
  workspace_id uuid,
  org_id uuid,
  kind text NOT NULL CHECK (kind IN ('workspace','backup-copy','recovery','computer-build','ready-copy','ready-copy-test','base-build')),
  status text NOT NULL CHECK (status IN ('pending','processing','blocked','completed','unknown')),
  stage text,
  expected_by timestamptz,
  requested_at timestamptz NOT NULL,
  last_checked_at timestamptz,
  completed_at timestamptz,
  next_check_at timestamptz,
  checks integer NOT NULL DEFAULT 0,
  alerted_at timestamptz,
  CHECK (status = 'completed' OR completed_at IS NULL),
  CHECK ((status IN ('completed','unknown')) = (next_check_at IS NULL))
);
CREATE INDEX cloud_v2_deletion_receipts_due ON cloud_v2_deletion_receipts(next_check_at,operation_id) WHERE next_check_at IS NOT NULL;
ALTER TABLE cloud_v2_deletion_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_deletion_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_deletion_receipts USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE ON cloud_v2_deletion_receipts TO zeros_app;

-- updated_at moves during a restore and a retry can reuse the stop generation.
-- Stamp the request on the state change itself, including wakes from the prompt outbox.
ALTER TABLE cloud_v2_workspaces ADD COLUMN start_requested_at timestamptz(3);

CREATE TABLE cloud_v2_start_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES cloud_v2_workspaces(id) ON DELETE CASCADE,
  org_id uuid NOT NULL,
  asked_at timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('new','ready_copy','wake','warm_wake','restore','maintenance','restart')),
  result text CHECK (result IN ('ready','failed','given_up','replaced')),
  ready_at timestamptz,
  ended_at timestamptz,
  stuck_in text,
  reason text,
  steps jsonb NOT NULL DEFAULT '{}',
  unknown_steps boolean NOT NULL DEFAULT false,
  runtime_sha256 text CHECK (runtime_sha256 ~ '^[0-9a-f]{64}$'),
  runtime_changed boolean,
  runtime_kept boolean,
  machine_size text NOT NULL DEFAULT 'provider_default',
  maintenance_attempt uuid,
  UNIQUE NULLS NOT DISTINCT (workspace_id, asked_at, maintenance_attempt),
  CHECK ((kind='maintenance') = (maintenance_attempt IS NOT NULL)),
  CHECK ((result IS NULL) = (ended_at IS NULL)),
  CHECK ((result IS NOT DISTINCT FROM 'ready') = (ready_at IS NOT NULL))
);
CREATE INDEX cloud_v2_start_records_day ON cloud_v2_start_records(asked_at);
CREATE INDEX cloud_v2_start_records_pending ON cloud_v2_start_records(workspace_id) WHERE result IS NULL;
ALTER TABLE cloud_v2_start_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_start_records FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_start_records USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_v2_start_records TO zeros_app;

-- The shared listener receives the event only after commit. No record writes in the start transaction.
CREATE FUNCTION cloud_v2_start_notice() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous text;
  event text;
  refusal text;
  stamp timestamptz(3);
BEGIN
  stamp := clock_timestamp();
  IF TG_OP = 'UPDATE' THEN
    previous := OLD.state;
    IF previous = NEW.state THEN
      IF NEW.worker_refused_at IS NULL OR NEW.worker_refused_at IS NOT DISTINCT FROM OLD.worker_refused_at THEN RETURN NEW; END IF;
      event := 'refusal';
      refusal := NEW.worker_refusal_code;
    ELSIF NEW.state='failed' AND OLD.worker_token_hash IS NOT NULL AND NEW.worker_token_hash IS NULL
        AND NEW.error_code=OLD.worker_refusal_code THEN
      refusal := OLD.worker_refusal_code;
    END IF;
  END IF;
  IF NEW.state IN ('creating','starting') AND coalesce(previous,'') NOT IN ('creating','starting') THEN
    NEW.start_requested_at := greatest(stamp, NEW.start_requested_at + interval '1 millisecond');
    event := CASE WHEN NEW.state='creating' THEN 'new' WHEN previous='running' THEN 'restart' ELSE 'wake' END;
  ELSIF NEW.state='deleted' THEN event := 'deleted';
  ELSIF event IS NULL AND previous IN ('creating','starting') AND NEW.start_requested_at IS NOT NULL THEN
    event := CASE WHEN NEW.state='running' THEN 'ready' WHEN NEW.state='failed' THEN 'failed'
      WHEN NEW.state IN ('stopping','stopped','deleting') THEN 'given_up' END;
  END IF;
  -- A full notification queue can fail at commit, outside the exception handler.
  -- Stop adding optional traffic at PostgreSQL's half-full warning threshold.
  IF event IS NOT NULL AND pg_notification_queue_usage() < 0.5 THEN
    PERFORM pg_notify('zeros_cloud_v2_start', json_build_object('id', NEW.id, 'event', event, 'refusal', refusal,
      'asked', (extract(epoch FROM NEW.start_requested_at)*1000)::bigint,
      'at', (extract(epoch FROM stamp)*1000)::bigint,
      'stopped', (extract(epoch FROM greatest(NEW.stopped_at,NEW.machine_stopped_at))*1000)::bigint)::text);
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'cloud start % %', NEW.id, SQLSTATE;
  RETURN NEW;
END $$;

CREATE TRIGGER zz_cloud_v2_start_notice BEFORE INSERT OR UPDATE OF state,worker_refused_at ON cloud_v2_workspaces
  FOR EACH ROW EXECUTE FUNCTION cloud_v2_start_notice();
