-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

CREATE INDEX cloud_agent_credential_organizations_credential ON cloud_agent_credential_organizations(credential_id);

-- An agent login that no organization of its person uses any more: nobody can choose it again. What is stored of it is
-- deleted, and it is revoked. True: it was there to delete. A reference to a login kept in Dev stores none, and stays.
-- zeros-expand-exception: unlinked-login-erasure Deletes only what nobody can choose any more, one login at a time
CREATE FUNCTION delete_unlinked_agent_credential(unlinked uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- Two organizations that let it go at the same time wait for each other here, so the second one sees that it was the last.
  PERFORM 1 FROM public.cloud_agent_credentials WHERE id = unlinked FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.cloud_agent_credential_organizations WHERE credential_id = unlinked)
    -- Chosen, but without a link: nothing here forbids that, and it is in use.
    OR EXISTS (SELECT 1 FROM public.cloud_agent_organization_connections WHERE credential_id = unlinked)
    OR EXISTS (SELECT 1 FROM public.cloud_agent_credential_versions WHERE credential_id = unlinked AND material_mode = 'dev-reference') THEN
    RETURN false;
  END IF;
  DELETE FROM public.cloud_agent_credential_versions WHERE credential_id = unlinked;
  DELETE FROM public.cloud_codex_auth_caches WHERE credential_id = unlinked;
  UPDATE public.cloud_agent_credentials SET revoked_at = now(), revision = revision + 1, updated_at = now()
    WHERE id = unlinked AND revoked_at IS NULL;
  RETURN true;
END;
$$;

-- Whichever way the last link ends: "Remove", leaving an organization or being taken out of it, the organization's own end.
-- At the end of the transaction, so a link that is removed and set again in one never counts.
CREATE FUNCTION cloud_agent_credential_link_ended() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE previous_system text := current_setting('app.system',true);
BEGIN
  PERFORM set_config('app.system','on',true);
  BEGIN
    PERFORM public.delete_unlinked_agent_credential(OLD.credential_id);
  EXCEPTION WHEN OTHERS THEN
    -- A member still there has pressed "Remove", which fails with it: nobody hears that a login is gone while it isn't.
    -- Ending a membership never fails because of one: the regular pass (agent-credentials/unlinked.ts) deletes it then.
    IF EXISTS (SELECT 1 FROM public.organization_members WHERE org_id = OLD.org_id AND user_id = OLD.owner_user_id) THEN RAISE; END IF;
  END;
  PERFORM set_config('app.system',coalesce(previous_system,''),true);
  RETURN NULL;
END;
$$;
-- zeros-expand-exception: privilege-tightening Only the table's trigger calls the new link function
REVOKE ALL ON FUNCTION cloud_agent_credential_link_ended() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER cloud_agent_credential_link_ended AFTER DELETE ON cloud_agent_credential_organizations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cloud_agent_credential_link_ended();
