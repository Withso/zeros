-- zeros-migration: expand
-- Ticket issuance holds the organization row. The existing grant outbox
-- notifies all removal listeners on commit. Local grants stay live.
CREATE FUNCTION end_cloud_drive_access() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.drive_grants SET due_at=clock_timestamp()
    WHERE org_id=OLD.id AND workspace_id IS NOT NULL AND due_at IS NULL;
  RETURN NULL;
END;
$$;
-- zeros-expand-exception: privilege-tightening Only the organization trigger calls this function.
REVOKE ALL ON FUNCTION end_cloud_drive_access() FROM PUBLIC;
CREATE TRIGGER zzz_end_cloud_drive AFTER UPDATE ON organizations
  FOR EACH ROW WHEN (OLD.cloud_workspaces_allowed AND NOT NEW.cloud_workspaces_allowed AND NOT NEW.is_personal)
  EXECUTE FUNCTION end_cloud_drive_access();
