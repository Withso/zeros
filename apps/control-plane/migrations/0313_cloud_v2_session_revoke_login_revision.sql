-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- A worker of a workspace that is not activated may hold its creator's GitHub credential for up to two hours
-- (github-token-hold-v2) and drops it when the workspace's login revision changes. When one of the creator's sessions
-- is revoked (sign-out, a WorkOS revocation, account erasure), this advances the revision of the creator's live
-- workspaces in the same transaction and announces it on the login channel, so the held credential goes at once and
-- the next request is decided again. Access to the workspace itself is unchanged.
CREATE FUNCTION cloud_v2_session_revoked_logins() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE organization uuid;
BEGIN
  -- Only an active session's revocation: an expired one also carries revoked_at (0013_auth_lifecycle.sql), and a session
  -- that already ended was counted when it did.
  IF TG_OP = 'UPDATE' AND OLD.status <> 'active' THEN RETURN NULL; END IF;
  FOR organization IN
    WITH relogged AS (
      UPDATE public.cloud_v2_workspaces w SET login_revision = login_revision + 1
      -- Through the person's memberships, on the (org_id, creator_user_id) index: a sign-out never scans every workspace,
      -- and a workspace whose creator is no longer a member already refuses its worker.
      WHERE w.org_id IN (SELECT m.org_id FROM public.organization_members m WHERE m.user_id = NEW.user_id)
        AND w.creator_user_id = NEW.user_id AND w.execution_mode <> 'active' AND w.state <> 'deleted'
        AND w.state IN ('creating','starting','running','stopping')
      RETURNING w.org_id
    ) SELECT DISTINCT org_id FROM relogged
  LOOP
    PERFORM pg_notify('zeros_cloud_v2_logins', json_build_object('ownerUserId', NEW.user_id, 'organizationId', organization)::text);
  END LOOP;
  RETURN NULL;
END;
$$;
-- zeros-expand-exception: privilege-tightening Only the session revocation trigger calls the new session login function
REVOKE ALL ON FUNCTION cloud_v2_session_revoked_logins() FROM PUBLIC;

-- Lock order: a Local Command request locks its workspace, then the Mac; a shutdown that revokes its worker locks the
-- workspace, then its connect tickets. A session revocation must take the workspace first as well. Every revocation
-- writer updates auth_sessions before it records the security event (which expires the tickets), and Postgres fires a
-- row's AFTER triggers in name order, so this trigger is named to run before every other auth_sessions trigger
-- (execution fencing, then Local Command fencing of the Mac): workspace, then contexts and Macs, then tickets.
CREATE TRIGGER cloud_v2_a_session_revoked_logins AFTER INSERT OR UPDATE OF status ON auth_sessions
  FOR EACH ROW WHEN (NEW.user_id IS NOT NULL AND NEW.status = 'revoked')
  EXECUTE FUNCTION cloud_v2_session_revoked_logins();
