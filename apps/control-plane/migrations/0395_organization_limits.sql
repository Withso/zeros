-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- What an organization used in one period, so that starting work reads one row and never adds up the month.
-- The row carries the start of its period: another start needs no new column.
CREATE TABLE organization_cloud_usage (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  period_start timestamptz NOT NULL,
  seconds_by_size jsonb NOT NULL,
  cloud_minutes numeric NOT NULL CHECK (cloud_minutes >= 0),
  -- The database's time of the counting, not of the writing: of two counts the later one stays.
  counted_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, period_start)
);

-- Where a limit would have stopped work. It names no person and no workspace.
CREATE TABLE organization_limit_notes (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  limit_name text NOT NULL CHECK (limit_name IN ('cloud_minutes')),
  moment text NOT NULL CHECK (moment IN ('create','start','open','send','wake','pull')),
  day date NOT NULL,
  plan organization_plan_id NOT NULL,
  -- False: the organization has no plan, and this is the one it was compared with.
  given boolean NOT NULL,
  answer text NOT NULL CHECK (answer IN ('noted')),
  times bigint NOT NULL CHECK (times > 0),
  PRIMARY KEY (org_id, day, limit_name, moment, plan, given, answer)
);

ALTER TABLE organization_cloud_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_cloud_usage FORCE ROW LEVEL SECURITY;
ALTER TABLE organization_limit_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_limit_notes FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_cloud_usage_system ON organization_cloud_usage USING (app_is_system());
CREATE POLICY organization_limit_notes_system ON organization_limit_notes USING (app_is_system());
-- zeros-expand-exception: privilege-tightening Remove the default grants on the new tables.
REVOKE ALL ON organization_cloud_usage, organization_limit_notes FROM PUBLIC, zeros_app;
GRANT SELECT, INSERT, UPDATE ON organization_cloud_usage, organization_limit_notes TO zeros_app;

-- The one place that says which seconds count. Reports and limits both read it.
-- A healthy machine may go five minutes between observations. Allow two intervals, capped by any earlier stop.
-- The bounds of a missing start or stop are the ones the next edge will persist.
-- Row security makes PostgreSQL expect far too few rows here, and it would compare every period with every workspace.
CREATE FUNCTION cloud_usage_periods(target_org_id uuid, from_time timestamptz, until_time timestamptz,
  signal_margin interval DEFAULT '10 minutes', message_only boolean DEFAULT false)
RETURNS TABLE (workspace_id uuid, user_id uuid, cpus integer, seconds numeric)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp SET enable_nestloop = off AS $$
  WITH periods AS (
    SELECT p.workspace_id,p.user_id,p.cpus,p.started_at,p.last_seen_at,p.boat_stopped_at,
      CASE WHEN p.ended_at IS NOT NULL THEN p.ended_at
        WHEN w.id IS NULL THEN coalesce(p.last_seen_at,p.started_at)
        WHEN w.state='running' AND w.archived_at IS NULL THEN NULL
        ELSE public.cloud_awake_recovered_stop(p.started_at,w.stopped_at,w.archived_at,
          p.boat_stopped_at,w.updated_at,statement_timestamp()) END AS ended_at
    FROM public.cloud_awake_periods p
    LEFT JOIN public.cloud_v2_workspaces w ON p.ended_at IS NULL AND w.id=p.workspace_id AND w.org_id=p.org_id
    WHERE p.org_id=target_org_id AND p.started_at<until_time AND (p.ended_at IS NULL OR p.ended_at>from_time)
    UNION ALL
    -- Same provisional size as the trigger for a recovered start.
    SELECT w.id,w.creator_user_id,4,
      public.cloud_awake_recovered_start(w.running_at,w.created_at,
        (SELECT max(p.ended_at) FROM public.cloud_awake_periods p WHERE p.workspace_id=w.id AND p.ended_at IS NOT NULL),
        statement_timestamp()),NULL,NULL,NULL
    FROM public.cloud_v2_workspaces w
    WHERE w.org_id=target_org_id AND w.state='running' AND w.archived_at IS NULL AND w.created_at<until_time
      AND NOT EXISTS (SELECT 1 FROM public.cloud_awake_periods p WHERE p.workspace_id=w.id AND p.ended_at IS NULL)
  ), used AS (
    SELECT p.*,least(f.first_message_at,CASE WHEN NOT message_only THEN f.first_person_activity_at END) AS first_use
    FROM periods p JOIN public.cloud_first_uses f ON f.org_id=target_org_id AND f.workspace_id=p.workspace_id
  ), counted AS (
    SELECT u.workspace_id,u.user_id,u.cpus,extract(epoch FROM
      least(until_time,statement_timestamp(),u.ended_at,u.last_seen_at+signal_margin,
        CASE WHEN u.boat_stopped_at>=u.started_at THEN u.boat_stopped_at END)
      - greatest(u.started_at,from_time,u.first_use)) AS seconds
    FROM used u WHERE u.first_use IS NOT NULL
  )
  SELECT c.workspace_id,c.user_id,c.cpus,c.seconds FROM counted c WHERE public.app_require_system() AND c.seconds>0
$$;

-- This month in UTC, up to now. The server passes what a minute of each size costs.
CREATE FUNCTION organization_cloud_count(target_org_id uuid, size_factors jsonb) RETURNS public.organization_cloud_usage
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE counted public.organization_cloud_usage; known boolean;
BEGIN
  counted.org_id := target_org_id;
  counted.counted_at := statement_timestamp();
  counted.period_start := date_trunc('month',counted.counted_at,'UTC');
  SELECT coalesce(jsonb_object_agg(s.cpus,s.seconds),'{}'),coalesce(sum(s.seconds*s.factor)/60,0),coalesce(bool_and(s.factor IS NOT NULL),true)
    INTO counted.seconds_by_size,counted.cloud_minutes,known
    FROM (SELECT p.cpus,sum(p.seconds) AS seconds,(size_factors->>p.cpus::text)::numeric AS factor
      FROM public.cloud_usage_periods(target_org_id,counted.period_start,counted.counted_at) p GROUP BY p.cpus) s;
  IF NOT known THEN RAISE EXCEPTION 'Unknown machine size'; END IF;
  RETURN counted;
END;
$$;

-- One organization that can't be counted doesn't stop the others.
CREATE FUNCTION organization_cloud_counts(target_org_ids uuid[], size_factors jsonb) RETURNS SETOF public.organization_cloud_usage
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE target uuid;
BEGIN
  FOREACH target IN ARRAY target_org_ids LOOP
    BEGIN
      RETURN NEXT public.organization_cloud_count(target,size_factors);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'Cloud minutes unavailable for organization % (%)',target,SQLSTATE;
    END;
  END LOOP;
END;
$$;

-- May this organization start work now? What can't be answered is allowed, and an error never leaves this function,
-- because it runs inside the transaction of a person's message. "Used up" always stands on a number of the last minute.
-- A given plan is compared even while the server's plan switch is off. That is right for notes only: before this may
-- refuse, it has to follow the switch, as organization_plan_rules does.
CREATE FUNCTION organization_work_check(target_org_id uuid, minute_limits jsonb, size_factors jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '100ms' AS $$
DECLARE
  -- Plain types only: a table's row type is looked up, and waits for the table's lock, before the error block below begins.
  observed timestamptz := statement_timestamp();
  usage record;
  counted jsonb;
  compared text;
  given boolean;
  minutes numeric;
BEGIN
  PERFORM public.app_require_system();
  SELECT u.* INTO usage FROM public.organization_cloud_usage u
    WHERE u.org_id=target_org_id AND u.period_start=date_trunc('month',observed,'UTC');
  IF NOT FOUND THEN RETURN '{"answer":"allowed"}'; END IF;
  compared := public.organization_plan_at(target_org_id,observed)::text;
  given := compared IS NOT NULL;
  -- Only for the notes, until every organization has a plan.
  compared := coalesce(compared,CASE WHEN EXISTS (SELECT 1 FROM public.organization_members m
    WHERE m.org_id=target_org_id AND public.account_pro_active(m.user_id)) THEN 'pro' ELSE 'free' END);
  IF NOT minute_limits ? compared THEN RAISE EXCEPTION 'Unknown organization plan'; END IF;
  minutes := (minute_limits->>compared)::numeric;
  IF minutes IS NULL OR usage.cloud_minutes<minutes THEN RETURN '{"answer":"allowed"}'; END IF;
  IF usage.counted_at<observed-interval '1 minute' THEN
    usage := public.organization_cloud_count(target_org_id,size_factors);
    counted := to_jsonb(usage);
  END IF;
  RETURN jsonb_build_object('answer',CASE WHEN usage.cloud_minutes<minutes THEN 'allowed' ELSE 'noted' END,
    'plan',compared,'given',given,'day',(observed AT TIME ZONE 'UTC')::date,'counted',counted);
EXCEPTION WHEN query_canceled OR OTHERS THEN
  RETURN jsonb_build_object('answer','allowed','error',SQLSTATE);
END;
$$;
-- zeros-expand-exception: privilege-tightening Only the application reads usage and limits.
REVOKE ALL ON FUNCTION cloud_usage_periods(uuid,timestamptz,timestamptz,interval,boolean), organization_cloud_count(uuid,jsonb), organization_cloud_counts(uuid[],jsonb), organization_work_check(uuid,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cloud_usage_periods(uuid,timestamptz,timestamptz,interval,boolean), organization_cloud_count(uuid,jsonb), organization_cloud_counts(uuid[],jsonb), organization_work_check(uuid,jsonb,jsonb) TO zeros_app;
