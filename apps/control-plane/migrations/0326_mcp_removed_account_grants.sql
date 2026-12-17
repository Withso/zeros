-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Remove and Undo keep every account's grant (0324) on any replica. A replica
-- released before 0324 knows organization_mcp_oauth but not
-- organization_mcp_account_grants, so during a rolling deploy:
--   * its Remove snapshots a member without account_grants, then deleting the
--     server drops those grants with their accounts;
--   * its Undo restores accounts and organization_mcp_oauth, ignores
--     account_grants, then deletes the snapshot.
-- These triggers do the missing half in the same statement. This release's
-- Remove and Undo already do it, and then the triggers change nothing.
-- New functions and triggers only; no existing row is rewritten.

-- Remove: a member snapshot written without account_grants takes them from
-- the live table while the server still exists.
CREATE FUNCTION organization_mcp_removed_member_account_grants() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.account_grants = '[]'::jsonb THEN
    NEW.account_grants := coalesce((SELECT jsonb_agg(to_jsonb(n)) FROM organization_mcp_account_grants n
      WHERE n.extension_id = NEW.server_id AND n.owner_user_id = NEW.user_id), '[]'::jsonb);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER organization_mcp_removed_member_account_grants BEFORE INSERT ON organization_mcp_removed_members
  FOR EACH ROW EXECUTE FUNCTION organization_mcp_removed_member_account_grants();

-- Undo: when a snapshot goes, a grant whose account is live again on the same
-- server, under the sign-in binding it was saved with, comes back unless the
-- account already has a grant in either table. Only a restore brings the same
-- account ids back: a server added again under the id gets new accounts, and a
-- purge leaves no account, so neither brings a grant back.
CREATE FUNCTION organization_mcp_restored_account_grants() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO organization_mcp_account_grants(extension_id,account_id,owner_user_id,org_id,binding,revision,envelope,
      refresh_claim,refresh_started_at,access_expires_at,refreshable,sign_in_revision,created_at)
    SELECT r.extension_id,r.account_id,r.owner_user_id,r.org_id,r.binding,r.revision,r.envelope,
      NULL,NULL,r.access_expires_at,coalesce(r.refreshable,false),coalesce(r.sign_in_revision,1),coalesce(r.created_at,clock_timestamp())
    FROM jsonb_populate_recordset(NULL::organization_mcp_account_grants, OLD.account_grants) r
    WHERE EXISTS(SELECT 1 FROM organization_mcp_accounts a
        WHERE a.id = r.account_id AND a.extension_id = r.extension_id AND a.owner_user_id = r.owner_user_id)
      AND EXISTS(SELECT 1 FROM organization_extensions e WHERE e.id = r.extension_id AND e.oauth_binding = r.binding)
      AND NOT EXISTS(SELECT 1 FROM organization_mcp_oauth g WHERE g.account_id = r.account_id)
    ON CONFLICT DO NOTHING;
  RETURN OLD;
END $$;
CREATE TRIGGER organization_mcp_restored_account_grants BEFORE DELETE ON organization_mcp_removed_members
  FOR EACH ROW WHEN (OLD.account_grants <> '[]'::jsonb) EXECUTE FUNCTION organization_mcp_restored_account_grants();
