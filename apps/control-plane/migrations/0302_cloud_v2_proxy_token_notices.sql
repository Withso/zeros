-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Proxy-token verdicts (cloud/authority-revision-cache.ts, CLOUD_V2_AUTHORITY_REVISION_CACHE): a change to a live proxy
-- token row that the cached proxy read decides on notifies zeros_cloud_v2_worker_session with w: and its workspace, the
-- 0300 channel and payload. Every revocation that cuts a token's expires_at (0184, 0189, 0201, 0243, 0270, 0301) and
-- every delete of a live token is covered. A row already past its expiry cannot back a verdict (an entry ends at its
-- token's expiry), so the sweep of long-expired tokens in issueToken sends nothing; nor do other token kinds or used_at
-- writes. A new token cannot end an existing verdict (refusals are never kept), so INSERT does not notify.
CREATE FUNCTION notify_cloud_v2_proxy_token() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.kind <> 'proxy' AND (TG_OP = 'DELETE' OR NEW.kind <> 'proxy') THEN RETURN NULL; END IF;
  IF OLD.expires_at <= clock_timestamp() THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND NEW.workspace_id IS NOT DISTINCT FROM OLD.workspace_id AND NEW.token_hash IS NOT DISTINCT FROM OLD.token_hash
    AND NEW.kind IS NOT DISTINCT FROM OLD.kind AND NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at THEN RETURN NULL; END IF;
  PERFORM pg_notify('zeros_cloud_v2_worker_session', coalesce('w:' || OLD.workspace_id::text, 'flush'));
  IF TG_OP = 'UPDATE' AND NEW.workspace_id IS DISTINCT FROM OLD.workspace_id THEN
    PERFORM pg_notify('zeros_cloud_v2_worker_session', coalesce('w:' || NEW.workspace_id::text, 'flush'));
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER zz_cloud_v2_proxy_token AFTER DELETE OR UPDATE ON cloud_v2_tokens
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_proxy_token();
