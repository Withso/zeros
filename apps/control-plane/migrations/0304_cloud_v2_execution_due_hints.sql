-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Execution maintenance deadline hints (WORKER_EVENT_SCHEDULING). With event scheduling an idle lifecycle process
-- reads its next deadline (CloudExecutionMaintenance.nextDelayMs) only every 10 minutes, so a deadline written
-- sooner than that notifies it. An R2 boot's authority barrier ends 60 s after its recheck (AUTHORITY_RECHECK_GRACE_MS),
-- so a late recheck would stall the boot. The payload is the deadline in epoch milliseconds and carries no identity.
-- The worker still reads and claims from these tables. A later deadline needs no hint: the next safety read finds it
-- in time.
CREATE FUNCTION notify_cloud_v2_execution_due() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE due timestamptz;
BEGIN
  IF TG_TABLE_NAME = 'cloud_v2_authority_rechecks' THEN due := NEW.at; ELSE due := NEW.expires_at; END IF;
  IF due < clock_timestamp() + interval '10 minutes' THEN
    PERFORM pg_notify('zeros_cloud_v2_execution_due', floor(extract(epoch FROM due) * 1000)::bigint::text);
  END IF;
  RETURN NULL;
END;
$$;
-- zeros-expand-exception: privilege-tightening Removes PUBLIC EXECUTE only from the new deadline hint trigger function
REVOKE ALL ON FUNCTION notify_cloud_v2_execution_due() FROM PUBLIC;

-- Every recheck writer: the maintenance pass, a new R2 context (0253) and entitlement or seat changes (0253).
CREATE TRIGGER zz_cloud_v2_execution_due AFTER INSERT ON cloud_v2_authority_rechecks
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_execution_due();
-- A new live context, or a live context's expiry brought forward. Renewals move it later and stay quiet.
CREATE TRIGGER zz_cloud_v2_execution_due AFTER INSERT ON cloud_v2_execution_contexts
  FOR EACH ROW WHEN (NEW.state = 'active') EXECUTE FUNCTION notify_cloud_v2_execution_due();
CREATE TRIGGER zz_cloud_v2_execution_due_sooner AFTER UPDATE OF expires_at ON cloud_v2_execution_contexts
  FOR EACH ROW WHEN (NEW.state = 'active' AND NEW.expires_at < OLD.expires_at)
  EXECUTE FUNCTION notify_cloud_v2_execution_due();
