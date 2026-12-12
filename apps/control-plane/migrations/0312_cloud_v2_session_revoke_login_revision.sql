-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- A worker of a workspace that is not activated may hold its creator's GitHub credential for up to two hours
-- (github-token-hold-v2) and drops it when the workspace's login revision changes. A revoked or signed-out session of
-- that creator advances the revision of the creator's live workspaces in the revoking transaction and announces it on
-- the login channel, so the held credential goes at once and the next request is decided again. Access to the
-- workspace itself is unchanged.
CREATE FUNCTION cloud_v2_session_revoked_logins() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE organization uuid;
BEGIN
  FOR organization IN
    WITH relogged AS (
      UPDATE public.cloud_v2_workspaces w SET login_revision = login_revision + 1
      -- Through the person's memberships, on the (org_id, creator_user_id) index: a sign-out never scans every workspace,
      -- and a workspace whose creator is no longer a member already refuses its worker.
      WHERE w.org_id IN (SELECT m.org_id FROM public.organization_members m WHERE m.user_id = NEW.user_id)
        AND w.creator_user_id = NEW.user_id AND w.execution_mode <> 'active' AND w.state <> 'deleted'
        AND w.state IN ('creating','starting','running','stopping')
        AND (NEW.org_id IS NULL OR w.org_id = NEW.org_id)
        AND (NEW.workspace_id IS NULL OR w.id = NEW.workspace_id)
      RETURNING w.org_id
    ) SELECT DISTINCT org_id FROM relogged
  LOOP
    PERFORM pg_notify('zeros_cloud_v2_logins', json_build_object('ownerUserId', NEW.user_id, 'organizationId', organization)::text);
  END LOOP;
  RETURN NULL;
END;
$$;
-- zeros-expand-exception: privilege-tightening Only the security event trigger calls the new session login function
REVOKE ALL ON FUNCTION cloud_v2_session_revoked_logins() FROM PUBLIC;

-- Postgres fires a row's AFTER INSERT triggers in name order. This name sorts before 0184's trigger that expires the
-- session's connect tickets: like a shutdown that revokes a worker, a sign-out then locks the workspace before its
-- tickets, and the two cannot deadlock. (migrate.test.ts reserves its name for redefinitions of its function.)
CREATE TRIGGER cloud_v2_login_revision_on_session_revoked AFTER INSERT ON security_events
  FOR EACH ROW WHEN (NEW.kind = 'session.revoked' AND NEW.user_id IS NOT NULL)
  EXECUTE FUNCTION cloud_v2_session_revoked_logins();
