-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- zeros_security_event names whom an event can affect, so a listener can wake only those streams
-- (SECURITY_EVENT_SCOPED_WAKES): `<sequence>:u:<person>` for a session revocation, which changes only that session;
-- `<sequence>:o:<organization>[:u:<person>]` for an organization event, which can change any member's authority.
-- Account events change other people's authority (workspaces the person created, contexts they pay for) and keep
-- the bare `<sequence>`. Any other payload, an older listener and an older trigger mean "wake every stream".
-- zeros-expand-exception: security-event-wake-scope Adds the person or organization to the security event payload; channels and kinds are unchanged
CREATE OR REPLACE FUNCTION notify_security_event() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.kind='organization.data_changed' AND NEW.workspace_id IS NULL
    AND NEW.payload->>'resource'='cloud_workspace' THEN
    PERFORM pg_notify('zeros_cloud_v2_catalog', NEW.sequence::text || ':' || coalesce(NEW.org_id::text, ''));
  ELSE
    PERFORM pg_notify('zeros_security_event', NEW.sequence::text || CASE
      WHEN NEW.kind='session.revoked' AND NEW.user_id IS NOT NULL THEN ':u:' || NEW.user_id::text
      WHEN NEW.kind IN ('organization.access_revoked','organization.authorization_changed','organization.data_changed')
        AND NEW.org_id IS NOT NULL THEN ':o:' || NEW.org_id::text || coalesce(':u:' || NEW.user_id::text, '')
      ELSE '' END);
  END IF;
  RETURN NEW;
END;
$$;

-- A revocation's own wake carries the same scope, so it is the same notification (Postgres delivers one per
-- transaction). Account and workspace revocations keep '', which wakes every stream.
-- zeros-expand-exception: security-event-wake-scope Scopes the revoking event's wake like its row's; the revocation itself is unchanged
CREATE OR REPLACE FUNCTION revoke_cloud_v2_security_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE revoked uuid[];
BEGIN
  IF NEW.kind = 'session.revoked' THEN
    -- Missing session identity is never authority to revoke sibling devices.
    -- The relay also reads auth_sessions for open clients and ticket admission.
    UPDATE public.cloud_v2_tokens t SET expires_at = least(t.expires_at, clock_timestamp())
      FROM public.cloud_v2_workspaces w
      WHERE t.workspace_id = w.id AND t.kind = 'connect' AND t.used_at IS NULL
        AND t.user_id = NEW.user_id AND t.provider_session_id = NEW.provider_session_id
        AND (NEW.org_id IS NULL OR w.org_id = NEW.org_id)
        AND (NEW.workspace_id IS NULL OR w.id = NEW.workspace_id);
    PERFORM pg_notify('zeros_security_event', CASE WHEN NEW.user_id IS NOT NULL
      THEN NEW.sequence::text || ':u:' || NEW.user_id::text ELSE '' END);
  ELSIF NEW.kind IN ('account.revoked', 'account.authorization_changed',
                    'organization.access_revoked', 'workspace.authorization_changed')
     AND (NEW.user_id IS NOT NULL OR NEW.org_id IS NOT NULL OR NEW.workspace_id IS NOT NULL) THEN
    WITH changed AS (
      UPDATE public.cloud_v2_workspaces w
      SET access_epoch = access_epoch + 1, worker_token_hash = NULL,
          state = CASE WHEN state IN ('creating','starting','running') THEN 'stopping' ELSE state END,
          attempts = 0, next_attempt_at = NULL, updated_at = clock_timestamp()
      WHERE state <> 'deleted' AND (w.execution_mode<>'active' OR NEW.user_id IS NULL)
        AND (NEW.user_id IS NULL OR w.creator_user_id = NEW.user_id)
        AND (NEW.org_id IS NULL OR w.org_id = NEW.org_id)
        AND (NEW.workspace_id IS NULL OR w.id = NEW.workspace_id)
      RETURNING w.id
    ) SELECT array_agg(id) INTO revoked FROM changed;
    -- Its own statement: cloud_api_token_lifetime has already deleted the API tokens of every workspace it stopped.
    UPDATE public.cloud_v2_tokens SET expires_at = least(expires_at, clock_timestamp())
      WHERE workspace_id = ANY(revoked);
    PERFORM pg_notify('zeros_security_event', CASE WHEN NEW.kind = 'organization.access_revoked' AND NEW.org_id IS NOT NULL
      THEN NEW.sequence::text || ':o:' || NEW.org_id::text || coalesce(':u:' || NEW.user_id::text, '') ELSE '' END);
  END IF;
  RETURN NEW;
END;
$$;
