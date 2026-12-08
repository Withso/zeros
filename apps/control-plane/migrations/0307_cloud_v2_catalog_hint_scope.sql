-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- A pin is one person's: its hint names that person (user_id), so a stream reading with catalogScope
-- (AUTH_EVENTS_CATALOG_SCOPE) withholds it from teammates. user_id alone changes no delivery, since every member of the
-- organization still matches, and is never serialized. A pinner already being deleted leaves it NULL (organization-wide).
-- An upstream-only move (0294) keeps change 'pull_request' for older desktops and adds detail:false: no workspace
-- document carries the upstream, so only Git refs need reading. A stream without catalogScope strips it.
-- zeros-expand-exception: catalog-hint-scope Names a pin hint's person and marks an upstream-only hint; kinds, changes and channels are unchanged
CREATE OR REPLACE FUNCTION notify_cloud_v2_catalog_row() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE target uuid; organization uuid; change text; person uuid; extra jsonb := '{}'::jsonb;
BEGIN
  IF TG_TABLE_NAME='cloud_v2_workspaces' THEN
    IF TG_OP='DELETE' THEN
      target:=OLD.id; organization:=OLD.org_id; change:='deleted';
    ELSE
      target:=NEW.id; organization:=NEW.org_id;
      IF TG_OP='INSERT' THEN change:='created';
      ELSIF NEW.state='deleted' THEN change:='deleted';
      ELSIF ROW(NEW.state,NEW.error_code) IS DISTINCT FROM ROW(OLD.state,OLD.error_code) THEN change:='lifecycle';
      ELSE change:='document'; END IF;
      IF TG_OP='UPDATE' AND OLD.org_id IS DISTINCT FROM NEW.org_id THEN
        INSERT INTO public.security_events(kind,org_id,payload)
          SELECT 'organization.data_changed',o.id,jsonb_build_object('resource','cloud_workspace','workspaceId',target,'change','deleted')
          FROM public.organizations o WHERE o.id=OLD.org_id;
      END IF;
    END IF;
  ELSE
    IF TG_OP='DELETE' THEN target:=OLD.workspace_id; ELSE target:=NEW.workspace_id; END IF;
    SELECT org_id INTO organization FROM public.cloud_v2_workspaces WHERE id=target;
    change:=CASE WHEN TG_TABLE_NAME='cloud_v2_github_workspaces' THEN 'pull_request' ELSE 'document' END;
    IF TG_NAME='catalog_github_upstream_update' THEN extra:=jsonb_build_object('detail',false); END IF;
    IF TG_TABLE_NAME='cloud_v2_workspace_pins' THEN
      IF TG_OP='DELETE' THEN person:=OLD.user_id;
      ELSIF TG_OP='INSERT' OR OLD.user_id=NEW.user_id THEN person:=NEW.user_id; END IF;
      SELECT u.id INTO person FROM public.users u WHERE u.id=person;
    END IF;
    IF TG_OP='UPDATE' AND OLD.workspace_id IS DISTINCT FROM NEW.workspace_id THEN
      INSERT INTO public.security_events(kind,org_id,user_id,payload)
        SELECT 'organization.data_changed',w.org_id,person,jsonb_build_object('resource','cloud_workspace','workspaceId',w.id,'change',change)
        FROM public.cloud_v2_workspaces w JOIN public.organizations o ON o.id=w.org_id WHERE w.id=OLD.workspace_id;
    END IF;
  END IF;
  -- An organization cascade needs no catalog hint after the organization is gone.
  INSERT INTO public.security_events(kind,org_id,user_id,payload)
    SELECT 'organization.data_changed',o.id,person,jsonb_build_object('resource','cloud_workspace','workspaceId',target,'change',change)||extra
    FROM public.organizations o WHERE o.id=organization;
  RETURN NULL;
END;
$$;
