-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- App-room authority verdicts (cloud/app-access-cache.ts, CLOUD_V2_APP_ACCESS_CACHE): a change that can end a session's
-- or identity's part in the relay's read notifies zeros_security_stream_scope with the person, 0286's channel and
-- payload, in the writing transaction, whether or not the writer also records a security event. Covered: a session's
-- status, revocation, owner, subject or provider changing, an identity's status, owner, subject or provider changing,
-- and a delete of either. Other session writes (last_seen_at, token and proof bookkeeping, expiry, whose shortening
-- 0286 already announces) and inserts send nothing: a new row cannot end a verdict, as refusals are never kept.
CREATE FUNCTION notify_cloud_v2_app_access_session() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.user_id IS NOT DISTINCT FROM OLD.user_id
    AND NEW.provider IS NOT DISTINCT FROM OLD.provider AND NEW.provider_sub IS NOT DISTINCT FROM OLD.provider_sub
    AND (TG_TABLE_NAME <> 'auth_sessions' OR to_jsonb(NEW)->'revoked_at' IS NOT DISTINCT FROM to_jsonb(OLD)->'revoked_at') THEN
    RETURN NULL;
  END IF;
  PERFORM pg_notify('zeros_security_stream_scope', coalesce(OLD.user_id::text, ''));
  IF TG_OP = 'UPDATE' AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    PERFORM pg_notify('zeros_security_stream_scope', coalesce(NEW.user_id::text, ''));
  END IF;
  RETURN NULL;
END $$;
-- zeros-expand-exception: privilege-tightening Only table triggers call the new app access notification function
REVOKE ALL ON FUNCTION notify_cloud_v2_app_access_session() FROM PUBLIC;

CREATE TRIGGER zz_cloud_v2_app_access_session AFTER DELETE OR UPDATE ON auth_sessions
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_app_access_session();
CREATE TRIGGER zz_cloud_v2_app_access_session AFTER DELETE OR UPDATE ON user_identities
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_app_access_session();
