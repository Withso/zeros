-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A workspace can disappear during the month. Retain its opaque key until the organization goes.
-- Plain IDs keep counting writes from taking key-share locks on organizations and users.
-- The erasure triggers below handle both hard deletes and account anonymization.
CREATE TABLE cloud_awake_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  org_id uuid NOT NULL,
  user_id uuid,
  sandbox_id text,
  worker_boot_id uuid,
  cpus integer NOT NULL DEFAULT 4 CHECK (cpus > 0),
  cpus_confirmed boolean NOT NULL DEFAULT false,
  started_at timestamptz NOT NULL,
  start_recovered boolean NOT NULL DEFAULT false,
  ended_at timestamptz,
  end_reason text,
  last_seen_at timestamptz,
  boat_stopped_at timestamptz,
  CHECK ((ended_at IS NULL) = (end_reason IS NULL)),
  CHECK (ended_at >= started_at)
);
CREATE UNIQUE INDEX cloud_awake_open ON cloud_awake_periods(workspace_id) WHERE ended_at IS NULL;
CREATE INDEX cloud_awake_previous_end ON cloud_awake_periods(workspace_id, ended_at) WHERE ended_at IS NOT NULL;
CREATE INDEX cloud_awake_by_org ON cloud_awake_periods(org_id, started_at);
CREATE INDEX cloud_awake_by_user ON cloud_awake_periods(user_id) WHERE user_id IS NOT NULL;

CREATE TABLE cloud_first_uses (
  workspace_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  first_message_at timestamptz,
  first_person_activity_at timestamptz,
  CHECK (first_message_at IS NOT NULL OR first_person_activity_at IS NOT NULL)
);
CREATE INDEX cloud_first_uses_org ON cloud_first_uses(org_id);

ALTER TABLE cloud_awake_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_awake_periods FORCE ROW LEVEL SECURITY;
ALTER TABLE cloud_first_uses ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_first_uses FORCE ROW LEVEL SECURITY;
CREATE POLICY awake_system ON cloud_awake_periods USING (app_is_system());
CREATE POLICY first_uses_system ON cloud_first_uses USING (app_is_system());
-- The trigger functions below run as this owner, so none of them turns on the system context inside a person's transaction.
CREATE POLICY awake_owner ON cloud_awake_periods
  USING (current_user = pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = 'public.cloud_awake_periods'::regclass)));
CREATE POLICY first_uses_owner ON cloud_first_uses
  USING (current_user = pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = 'public.cloud_first_uses'::regclass)));
-- zeros-expand-exception: privilege-tightening Remove the default grants on the new tables.
REVOKE ALL ON cloud_awake_periods, cloud_first_uses FROM PUBLIC, zeros_app;
GRANT SELECT ON cloud_awake_periods, cloud_first_uses TO zeros_app;

-- Pure bounds shared with reports that run before the next edge repairs the record.
CREATE FUNCTION cloud_awake_recovered_start(running timestamptz, created timestamptz,
  previous_end timestamptz, observed timestamptz) RETURNS timestamptz
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT least(observed, greatest(running, created, previous_end));
$$;

CREATE FUNCTION cloud_awake_recovered_stop(started timestamptz, stopped timestamptz,
  archived timestamptz, boat_stop timestamptz, updated timestamptz, observed timestamptz) RETURNS timestamptz
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT greatest(started, least(observed, coalesce(least(
    CASE WHEN stopped >= started THEN stopped END,
    CASE WHEN archived >= started THEN archived END,
    CASE WHEN boat_stop >= started THEN boat_stop END
  ), updated)));
$$;

-- Only the workspace row serializes these edges. Recovery can return to running
-- with an old running_at. One database instant closes and opens adjacent periods.
CREATE FUNCTION record_cloud_awake_edge() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '100ms' AS $$
DECLARE
  at_time timestamptz := clock_timestamp();
  workspace uuid := coalesce(NEW.id,OLD.id);
  reason text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF OLD.state='running' AND OLD.archived_at IS NULL THEN
      reason := CASE WHEN TG_OP='DELETE' THEN 'delete'
        WHEN NEW.archived_at IS NOT NULL THEN 'archive'
        WHEN NEW.state <> 'running' THEN NEW.state
        WHEN OLD.boat_sandbox_id IS DISTINCT FROM NEW.boat_sandbox_id THEN 'sandbox'
        WHEN OLD.worker_boot_id IS DISTINCT FROM NEW.worker_boot_id THEN 'boot'
        WHEN OLD.creator_user_id IS DISTINCT FROM NEW.creator_user_id THEN 'creator'
        ELSE 'restart' END;
      UPDATE public.cloud_awake_periods SET ended_at=greatest(started_at,at_time),end_reason=reason
        WHERE workspace_id=workspace AND ended_at IS NULL;
      IF NOT FOUND THEN
        INSERT INTO public.cloud_awake_periods(workspace_id,org_id,user_id,sandbox_id,worker_boot_id,
          started_at,start_recovered,ended_at,end_reason)
        SELECT OLD.id,OLD.org_id,OLD.creator_user_id,OLD.boat_sandbox_id,OLD.worker_boot_id,
          public.cloud_awake_recovered_start(OLD.running_at,OLD.created_at,max(ended_at),at_time),true,at_time,reason
          FROM public.cloud_awake_periods WHERE workspace_id=workspace AND ended_at IS NOT NULL;
      END IF;
    ELSE
      UPDATE public.cloud_awake_periods SET end_reason='lost_stop',
        ended_at=public.cloud_awake_recovered_stop(started_at,OLD.stopped_at,OLD.archived_at,
          boat_stopped_at,OLD.updated_at,at_time)
        WHERE workspace_id=workspace AND ended_at IS NULL;
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.state='running' AND NEW.archived_at IS NULL THEN
    INSERT INTO public.cloud_awake_periods(workspace_id,org_id,user_id,sandbox_id,worker_boot_id,started_at)
      VALUES(NEW.id,NEW.org_id,NEW.creator_user_id,NEW.boat_sandbox_id,NEW.worker_boot_id,at_time);
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Cloud period unavailable for workspace % (%)',workspace,SQLSTATE;
  RETURN NULL;
END;
$$;
CREATE TRIGGER cloud_awake_insert AFTER INSERT ON cloud_v2_workspaces
  FOR EACH ROW WHEN (NEW.state='running' AND NEW.archived_at IS NULL) EXECUTE FUNCTION record_cloud_awake_edge();
-- Even an asleep-to-asleep change can replace the last update that dates a missed stop.
-- No column list: the recovery guard (0250) fails a workspace on updates that don't name its state.
CREATE TRIGGER cloud_awake_change AFTER UPDATE ON cloud_v2_workspaces
  FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state OR OLD.archived_at IS DISTINCT FROM NEW.archived_at
    OR (OLD.state='running' AND OLD.archived_at IS NULL
      AND ROW(OLD.worker_boot_id,OLD.boat_sandbox_id,OLD.creator_user_id)
        IS DISTINCT FROM ROW(NEW.worker_boot_id,NEW.boat_sandbox_id,NEW.creator_user_id)))
  EXECUTE FUNCTION record_cloud_awake_edge();
CREATE TRIGGER cloud_awake_delete AFTER DELETE ON cloud_v2_workspaces
  FOR EACH ROW EXECUTE FUNCTION record_cloud_awake_edge();

-- Keep both observations even when the first send precedes the first boot.
-- Skip the upsert entirely once the fact is recorded.
-- Only the system context may insert a message (0202), so the workspace row is always readable here.
CREATE FUNCTION record_cloud_first_message() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '100ms' AS $$
BEGIN
  INSERT INTO public.cloud_first_uses(workspace_id,org_id,first_message_at)
    SELECT w.id,w.org_id,NEW.created_at FROM public.cloud_v2_workspaces w WHERE w.id=NEW.workspace_id
      AND NOT EXISTS (SELECT 1 FROM public.cloud_first_uses WHERE workspace_id=w.id AND first_message_at<=NEW.created_at)
    ON CONFLICT (workspace_id) DO UPDATE SET first_message_at=least(cloud_first_uses.first_message_at,excluded.first_message_at);
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Cloud first message unavailable for workspace % (%)',NEW.workspace_id,SQLSTATE;
  RETURN NULL;
END;
$$;
CREATE TRIGGER cloud_first_message AFTER INSERT ON cloud_v2_prompt_outbox
  FOR EACH ROW EXECUTE FUNCTION record_cloud_first_message();

CREATE FUNCTION record_cloud_first_person_activity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '100ms' AS $$
BEGIN
  INSERT INTO public.cloud_first_uses(workspace_id,org_id,first_person_activity_at)
    SELECT NEW.id,NEW.org_id,NEW.machine_person_activity_at
    WHERE NOT EXISTS (SELECT 1 FROM public.cloud_first_uses WHERE workspace_id=NEW.id AND first_person_activity_at IS NOT NULL)
    ON CONFLICT (workspace_id) DO UPDATE SET first_person_activity_at=excluded.first_person_activity_at
      WHERE cloud_first_uses.first_person_activity_at IS NULL;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Cloud person activity unavailable for workspace % (%)',NEW.id,SQLSTATE;
  RETURN NULL;
END;
$$;
CREATE TRIGGER cloud_first_person_activity AFTER UPDATE ON cloud_v2_workspaces
  FOR EACH ROW WHEN (NEW.machine_person_activity_at IS NOT NULL AND OLD.machine_person_activity_at IS DISTINCT FROM NEW.machine_person_activity_at)
  EXECUTE FUNCTION record_cloud_first_person_activity();

-- Erasure anonymizes the user row in place. This is part of erasure and must succeed.
CREATE FUNCTION erase_cloud_awake_person() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.cloud_awake_periods SET user_id=NULL WHERE user_id=OLD.id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER cloud_awake_person_erased AFTER UPDATE OF auth_status,deleted_at ON users
  FOR EACH ROW WHEN (NEW.auth_status='deleted' AND NEW.deleted_at IS NOT NULL
    AND (OLD.auth_status IS DISTINCT FROM NEW.auth_status OR OLD.deleted_at IS NULL))
  EXECUTE FUNCTION erase_cloud_awake_person();

CREATE TRIGGER cloud_awake_person_deleted AFTER DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION erase_cloud_awake_person();

-- zeros-expand-exception: awake-erasure Remove only the deleted organization's usage.
CREATE FUNCTION erase_cloud_awake_organization() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  DELETE FROM public.cloud_awake_periods WHERE org_id=OLD.id;
  DELETE FROM public.cloud_first_uses WHERE org_id=OLD.id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER cloud_awake_organization_deleted AFTER DELETE ON organizations
  FOR EACH ROW EXECUTE FUNCTION erase_cloud_awake_organization();

-- zeros-expand-exception: privilege-tightening Trigger execution only.
REVOKE ALL ON FUNCTION record_cloud_awake_edge(), record_cloud_first_message(), record_cloud_first_person_activity(), erase_cloud_awake_person(), erase_cloud_awake_organization() FROM PUBLIC, zeros_app;

-- Writers are fenced by trigger installation. The legacy person mark is the most
-- recent activity (and was initialized by 0278), so its first time is unknown.
-- Reading the workspaces and messages needs the system context, for these two statements only.
SELECT set_config('app.system','on',true);
INSERT INTO cloud_awake_periods(workspace_id,org_id,user_id,sandbox_id,worker_boot_id,started_at)
  SELECT id,org_id,creator_user_id,boat_sandbox_id,worker_boot_id,statement_timestamp()
  FROM cloud_v2_workspaces WHERE state='running' AND archived_at IS NULL;
INSERT INTO cloud_first_uses(workspace_id,org_id,first_message_at)
  SELECT p.workspace_id,w.org_id,p.first_message_at
  FROM (SELECT workspace_id,min(created_at) AS first_message_at FROM cloud_v2_prompt_outbox GROUP BY workspace_id) p
  JOIN cloud_v2_workspaces w ON w.id=p.workspace_id;
SELECT set_config('app.system','',true);
