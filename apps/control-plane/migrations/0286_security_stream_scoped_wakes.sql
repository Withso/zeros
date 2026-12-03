-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Account event streams wake only for catalog notices of an organization they can see. The catalog payload gains the
-- organization (`<sequence>:<organization>`); a listener that cannot read it, and every older listener, wakes all.
-- zeros-expand-exception: catalog-notification-scope Adds the organization to the catalog payload; channels and authority notifications are unchanged
CREATE OR REPLACE FUNCTION notify_security_event() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.kind='organization.data_changed' AND NEW.workspace_id IS NULL
    AND NEW.payload->>'resource'='cloud_workspace' THEN
    PERFORM pg_notify('zeros_cloud_v2_catalog', NEW.sequence::text || ':' || coalesce(NEW.org_id::text, ''));
  ELSE
    PERFORM pg_notify('zeros_security_event', NEW.sequence::text);
  END IF;
  RETURN NEW;
END;
$$;

-- A stream re-reads its organizations and its provider session's end on every wake. Joining or leaving an
-- organization, and a shortened provider session, wake that person's account streams through their own channel
-- (payload: the user id); revocations stay on zeros_security_event. Extensions do not notify: a stream waits at most
-- until the end it loaded.
CREATE FUNCTION notify_security_stream_scope() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM pg_notify('zeros_security_stream_scope', coalesce(OLD.user_id::text, '')); END IF;
  IF TG_OP <> 'DELETE' AND (TG_OP = 'INSERT' OR NEW.user_id IS DISTINCT FROM OLD.user_id) THEN
    PERFORM pg_notify('zeros_security_stream_scope', coalesce(NEW.user_id::text, ''));
  END IF;
  RETURN NULL;
END;
$$;
-- zeros-expand-exception: privilege-tightening Only table triggers call the new stream scope notification function
REVOKE ALL ON FUNCTION notify_security_stream_scope() FROM PUBLIC;

CREATE TRIGGER security_stream_member_insert AFTER INSERT ON organization_members
  FOR EACH ROW EXECUTE FUNCTION notify_security_stream_scope();
CREATE TRIGGER security_stream_member_delete AFTER DELETE ON organization_members
  FOR EACH ROW EXECUTE FUNCTION notify_security_stream_scope();
CREATE TRIGGER security_stream_member_update AFTER UPDATE OF org_id,user_id ON organization_members
  FOR EACH ROW WHEN (ROW(NEW.org_id,NEW.user_id) IS DISTINCT FROM ROW(OLD.org_id,OLD.user_id))
  EXECUTE FUNCTION notify_security_stream_scope();
CREATE TRIGGER security_stream_session_shortened AFTER UPDATE OF provider_session_expires_at ON auth_sessions
  FOR EACH ROW WHEN (NEW.provider_session_expires_at IS NOT NULL
    AND (OLD.provider_session_expires_at IS NULL OR NEW.provider_session_expires_at < OLD.provider_session_expires_at))
  EXECUTE FUNCTION notify_security_stream_scope();
