-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Proxy-token verdicts (cloud/authority-revision-cache.ts, CLOUD_V2_AUTHORITY_REVISION_CACHE): a change to a token row
-- the cached proxy read decides on notifies zeros_cloud_v2_worker_session with w: and its workspace, through the 0300
-- function and trigger name, so the cache's run-time check finds it with the others. Every revocation that cuts a
-- token's expires_at (0184, 0189, 0201, 0243, 0270) and every delete is covered; used_at writes compare equal and send
-- nothing. A new token cannot end an existing verdict (refusals are never kept), so INSERT does not notify.
CREATE TRIGGER zz_cloud_v2_worker_session AFTER DELETE OR UPDATE ON cloud_v2_tokens
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('w', 'workspace_id', 'workspace_id', 'token_hash', 'kind', 'expires_at');
