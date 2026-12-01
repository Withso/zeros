-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Each control plane caches a verified token's resolved account for a few
-- seconds. Anything that decides whether that token is still accepted (the
-- session, the account's status, revision, deletion or staff role, the sign-in
-- identity) notifies it here in the same transaction, whichever code path
-- changed it, so a cached result never outlives a revocation.
CREATE FUNCTION notify_authentication_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_notify('zeros_authentication_change', '');
  RETURN NULL;
END;
$$;

CREATE TRIGGER auth_sessions_authentication_change
  AFTER UPDATE ON auth_sessions FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.revoked_at IS DISTINCT FROM NEW.revoked_at
     OR OLD.user_id IS DISTINCT FROM NEW.user_id OR OLD.provider_sub IS DISTINCT FROM NEW.provider_sub
     OR OLD.client_kind IS DISTINCT FROM NEW.client_kind
     OR OLD.provider_session_expires_at IS DISTINCT FROM NEW.provider_session_expires_at)
  EXECUTE FUNCTION notify_authentication_change();
CREATE TRIGGER auth_sessions_authentication_removal
  AFTER DELETE ON auth_sessions FOR EACH STATEMENT EXECUTE FUNCTION notify_authentication_change();

CREATE TRIGGER users_authentication_change
  AFTER UPDATE ON users FOR EACH ROW
  WHEN (OLD.auth_status IS DISTINCT FROM NEW.auth_status OR OLD.auth_revision IS DISTINCT FROM NEW.auth_revision
     OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.staff_role IS DISTINCT FROM NEW.staff_role
     OR OLD.email IS DISTINCT FROM NEW.email OR OLD.display_name IS DISTINCT FROM NEW.display_name
     OR OLD.avatar_url IS DISTINCT FROM NEW.avatar_url)
  EXECUTE FUNCTION notify_authentication_change();
CREATE TRIGGER users_authentication_removal
  AFTER DELETE ON users FOR EACH STATEMENT EXECUTE FUNCTION notify_authentication_change();

CREATE TRIGGER user_identities_authentication_change
  AFTER UPDATE ON user_identities FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.user_id IS DISTINCT FROM NEW.user_id
     OR OLD.provider IS DISTINCT FROM NEW.provider OR OLD.provider_sub IS DISTINCT FROM NEW.provider_sub)
  EXECUTE FUNCTION notify_authentication_change();
CREATE TRIGGER user_identities_authentication_arrival
  AFTER INSERT OR DELETE ON user_identities FOR EACH STATEMENT EXECUTE FUNCTION notify_authentication_change();
