-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- In-memory sign-in verdicts (src/sign-in-verdicts.ts, behind AUTH_SIGN_IN_CACHE) are dropped in the transaction that
-- changes anything the request sign-in check reads for a person: the account, its identities, a session's status or
-- binding, a browser session's binding. Payload `u:<user id>`; a row with no person sends an empty payload, which drops
-- every verdict. Bookkeeping writes (last_seen_at, last_token_expires_at, browser refreshes) do not notify.
CREATE FUNCTION notify_sign_in_verdict() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  person text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    person := to_jsonb(OLD) ->> TG_ARGV[0];
    PERFORM pg_notify('zeros_sign_in', CASE WHEN person IS NULL THEN '' ELSE 'u:' || person END);
  END IF;
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND (to_jsonb(NEW) ->> TG_ARGV[0]) IS DISTINCT FROM (to_jsonb(OLD) ->> TG_ARGV[0])) THEN
    person := to_jsonb(NEW) ->> TG_ARGV[0];
    PERFORM pg_notify('zeros_sign_in', CASE WHEN person IS NULL THEN '' ELSE 'u:' || person END);
  END IF;
  RETURN NULL;
END;
$$;
-- zeros-expand-exception: privilege-tightening Only sign-in table triggers call the new function
REVOKE ALL ON FUNCTION notify_sign_in_verdict() FROM PUBLIC;

CREATE TRIGGER sign_in_verdict_account AFTER UPDATE OF email,display_name,avatar_url,staff_role,auth_status,auth_revision,deleted_at
  ON users FOR EACH ROW WHEN (
    ROW(OLD.email,OLD.display_name,OLD.avatar_url,OLD.staff_role,OLD.auth_status,OLD.auth_revision,OLD.deleted_at)
    IS DISTINCT FROM ROW(NEW.email,NEW.display_name,NEW.avatar_url,NEW.staff_role,NEW.auth_status,NEW.auth_revision,NEW.deleted_at))
  EXECUTE FUNCTION notify_sign_in_verdict('id');
CREATE TRIGGER sign_in_verdict_account_delete AFTER DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION notify_sign_in_verdict('id');

CREATE TRIGGER sign_in_verdict_identity AFTER INSERT OR UPDATE OR DELETE ON user_identities
  FOR EACH ROW EXECUTE FUNCTION notify_sign_in_verdict('user_id');

CREATE TRIGGER sign_in_verdict_session AFTER UPDATE OF provider_sub,user_id,client_kind,status ON auth_sessions
  FOR EACH ROW WHEN (ROW(OLD.provider_sub,OLD.user_id,OLD.client_kind,OLD.status)
    IS DISTINCT FROM ROW(NEW.provider_sub,NEW.user_id,NEW.client_kind,NEW.status))
  EXECUTE FUNCTION notify_sign_in_verdict('user_id');
CREATE TRIGGER sign_in_verdict_session_delete AFTER DELETE ON auth_sessions
  FOR EACH ROW EXECUTE FUNCTION notify_sign_in_verdict('user_id');

CREATE TRIGGER sign_in_verdict_browser AFTER INSERT ON workos_browser_sessions
  FOR EACH ROW WHEN (NEW.kind = 'session') EXECUTE FUNCTION notify_sign_in_verdict('account_user_id');
CREATE TRIGGER sign_in_verdict_browser_update AFTER UPDATE OF kind,provider_session_id,provider_sub,account_user_id,account_revision
  ON workos_browser_sessions FOR EACH ROW WHEN ((OLD.kind = 'session' OR NEW.kind = 'session') AND
    ROW(OLD.kind,OLD.provider_session_id,OLD.provider_sub,OLD.account_user_id,OLD.account_revision)
    IS DISTINCT FROM ROW(NEW.kind,NEW.provider_session_id,NEW.provider_sub,NEW.account_user_id,NEW.account_revision))
  EXECUTE FUNCTION notify_sign_in_verdict('account_user_id');
