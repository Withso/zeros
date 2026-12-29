-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

CREATE TABLE drives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('project','private','bot')),
  project_id uuid REFERENCES cloud_projects(id) ON DELETE SET NULL,
  person_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  purge_after timestamptz,
  CHECK ((kind='private')=(person_id IS NOT NULL)),
  CHECK (kind='bot' OR (project_id IS NULL)=(deleted_at IS NOT NULL)),
  CHECK ((deleted_at IS NULL)=(purge_after IS NULL))
);
CREATE UNIQUE INDEX drives_project ON drives(project_id,kind,person_id) NULLS NOT DISTINCT WHERE project_id IS NOT NULL;
CREATE INDEX drives_org ON drives(org_id);
CREATE INDEX drives_bin ON drives(purge_after) WHERE purge_after IS NOT NULL;

CREATE FUNCTION bin_project_drive() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.deleted_at := clock_timestamp();
  NEW.purge_after := NEW.deleted_at + interval '30 days';
  RETURN NEW;
END;
$$;
CREATE TRIGGER bin_project_drive BEFORE UPDATE OF project_id ON drives
  FOR EACH ROW WHEN (OLD.project_id IS NOT NULL AND NEW.project_id IS NULL) EXECUTE FUNCTION bin_project_drive();

-- A live grant becomes its own durable delivery record on either FK action.
-- The partial unique key leaves room for an immediate rejoin before delivery.
CREATE SEQUENCE drive_revision MAXVALUE 9007199254740991;
GRANT USAGE ON SEQUENCE drive_revision TO zeros_app;
CREATE TABLE drive_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Keep the destination through a hard cascade, until the room acknowledges.
  drive_id uuid NOT NULL,
  workspace_id uuid,
  session_id uuid,
  CHECK ((workspace_id IS NULL) <> (session_id IS NULL)),
  org_id uuid NOT NULL,
  user_id uuid,
  project_id uuid REFERENCES cloud_projects(id) ON DELETE SET NULL,
  machine text NOT NULL,
  revision bigint NOT NULL,
  expires_at timestamptz NOT NULL,
  due_at timestamptz,
  FOREIGN KEY (org_id,user_id) REFERENCES organization_members(org_id,user_id) ON DELETE SET NULL (user_id)
);
CREATE UNIQUE INDEX drive_live ON drive_grants(drive_id,machine) WHERE due_at IS NULL;
CREATE INDEX drive_session ON drive_grants(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX drive_workspace ON drive_grants(workspace_id) WHERE workspace_id IS NOT NULL;
CREATE INDEX drive_person ON drive_grants(user_id) WHERE user_id IS NOT NULL;
CREATE INDEX drive_member ON drive_grants(org_id,user_id);
CREATE INDEX drive_project ON drive_grants(project_id);
CREATE INDEX drive_due ON drive_grants(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX drive_expiry ON drive_grants(expires_at);
CREATE FUNCTION queue_drive_removal() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.due_at := clock_timestamp();
  PERFORM pg_notify('zeros_drive_removal','');
  RETURN NEW;
END;
$$;
CREATE TRIGGER queue_drive_removal BEFORE UPDATE ON drive_grants FOR EACH ROW
  WHEN (OLD.due_at IS NULL AND (NEW.due_at IS NOT NULL OR (OLD.user_id IS NOT NULL AND NEW.user_id IS NULL) OR NEW.project_id IS NULL))
  EXECUTE FUNCTION queue_drive_removal();

ALTER TABLE drives ENABLE ROW LEVEL SECURITY;
ALTER TABLE drives FORCE ROW LEVEL SECURITY;
CREATE POLICY drives_system ON drives USING (app_is_system());
ALTER TABLE drive_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE drive_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY drive_grants_system ON drive_grants USING (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON drives, drive_grants TO zeros_app;

-- Compare the final row after BEFORE triggers, including columns they
-- changed that were absent from the original statement.
-- A tenant update may revoke a system grant, but cannot read or mint one.
-- On auth_sessions this runs after 0313 and all the workspace fences. Only
-- the outbox is locked here, never a workspace or a Mac after its grant.
CREATE FUNCTION end_drive_access() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME='auth_sessions' THEN
    UPDATE public.drive_grants SET due_at=clock_timestamp() WHERE session_id=OLD.id AND due_at IS NULL;
  ELSIF TG_TABLE_NAME='users' THEN
    UPDATE public.drive_grants SET due_at=clock_timestamp() WHERE user_id=OLD.id AND due_at IS NULL;
  ELSIF TG_TABLE_NAME='organizations' THEN
    UPDATE public.drive_grants SET due_at=clock_timestamp() WHERE org_id=OLD.id AND due_at IS NULL;
  ELSIF TG_TABLE_NAME='cloud_v2_workspaces' THEN
    UPDATE public.drive_grants SET due_at=clock_timestamp() WHERE workspace_id=OLD.id AND due_at IS NULL;
  ELSIF TG_TABLE_NAME='cloud_projects' THEN
    UPDATE public.drive_grants SET due_at=clock_timestamp() WHERE project_id=OLD.id AND due_at IS NULL;
  END IF;
  RETURN NULL;
END;
$$;
-- zeros-expand-exception: privilege-tightening Only the grant invalidation triggers call this function.
REVOKE ALL ON FUNCTION end_drive_access() FROM PUBLIC;
CREATE TRIGGER zzz_end_drive_session AFTER UPDATE ON auth_sessions
  FOR EACH ROW WHEN (OLD.status='active' AND NEW.status<>'active') EXECUTE FUNCTION end_drive_access();
CREATE TRIGGER zzz_drop_drive_session AFTER DELETE ON auth_sessions
  FOR EACH ROW EXECUTE FUNCTION end_drive_access();
CREATE TRIGGER zzz_end_drive_user AFTER UPDATE ON users
  FOR EACH ROW WHEN ((OLD.auth_status IS DISTINCT FROM NEW.auth_status AND NEW.auth_status<>'active')
    OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)) EXECUTE FUNCTION end_drive_access();
CREATE TRIGGER zzz_end_drive_org AFTER UPDATE ON organizations
  FOR EACH ROW WHEN ((OLD.lifecycle_status IS DISTINCT FROM NEW.lifecycle_status AND NEW.lifecycle_status<>'active')
    OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)) EXECUTE FUNCTION end_drive_access();
CREATE TRIGGER zzz_end_drive_workspace AFTER UPDATE ON cloud_v2_workspaces
  FOR EACH ROW WHEN (OLD.execution_mode IS DISTINCT FROM NEW.execution_mode OR
    OLD.private_owner_user_id IS DISTINCT FROM NEW.private_owner_user_id OR
    OLD.project_id IS DISTINCT FROM NEW.project_id OR (OLD.state IS DISTINCT FROM NEW.state AND NEW.state='deleted')) EXECUTE FUNCTION end_drive_access();
CREATE TRIGGER zzz_drop_drive_workspace AFTER DELETE ON cloud_v2_workspaces
  FOR EACH ROW EXECUTE FUNCTION end_drive_access();
CREATE TRIGGER zzz_end_drive_project AFTER UPDATE ON cloud_projects
  FOR EACH ROW WHEN (OLD.level IS DISTINCT FROM NEW.level OR OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id)
  EXECUTE FUNCTION end_drive_access();
