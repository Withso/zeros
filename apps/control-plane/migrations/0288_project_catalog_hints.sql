-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Document invalidations use 0248's durable row and 0286's organization wake.
-- Secondary checkout and GitHub metadata mutations share a transaction-local
-- set. Project renames and detaches already visit each workspace once.
CREATE FUNCTION notify_cloud_project_catalog_change() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  targets uuid[];
  seen uuid[];
  sent uuid[];
BEGIN
  IF TG_TABLE_NAME = 'cloud_projects' THEN
    INSERT INTO public.security_events(kind,org_id,payload)
      SELECT 'organization.data_changed',w.org_id,jsonb_build_object('resource','cloud_workspace','workspaceId',w.id,'change','document')
      FROM public.cloud_v2_workspaces w JOIN public.organizations o ON o.id=w.org_id
      WHERE w.org_id=OLD.org_id AND w.project_id=OLD.id AND NOT w.source_pending AND w.state <> 'deleted';
    RETURN NULL;
  ELSIF TG_TABLE_NAME = 'cloud_v2_workspaces' THEN
    INSERT INTO public.security_events(kind,org_id,payload)
      SELECT 'organization.data_changed',o.id,jsonb_build_object('resource','cloud_workspace','workspaceId',NEW.id,'change','document')
      FROM public.organizations o WHERE o.id=NEW.org_id AND NEW.state <> 'deleted';
    RETURN NULL;
  ELSIF TG_TABLE_NAME = 'cloud_workspace_environment_repository_pins' THEN
    SELECT array_agg(DISTINCT w.id) INTO targets
    FROM public.cloud_v2_workspace_repositories r JOIN public.cloud_v2_workspaces w ON w.id=r.workspace_id
    LEFT JOIN public.cloud_v2_github_sources s ON s.workspace_id=r.workspace_id AND s.source_repository=lower(r.repository)
    WHERE r.position > 0 AND w.folder IS NOT NULL AND NOT w.source_pending AND w.execution_mode <> 'active'
      AND ((OLD.report_state IS NOT NULL AND (w.id,coalesce(r.repository_id,s.repository_id))=(OLD.workspace_id,OLD.repository_id))
        OR (NEW.report_state IS NOT NULL AND (w.id,coalesce(r.repository_id,s.repository_id))=(NEW.workspace_id,NEW.repository_id)));
  ELSIF TG_TABLE_NAME = 'cloud_v2_workspace_repositories' THEN
    -- Compare the secondary checkout as the list presents it. A primary
    -- mirror, base commit, or a rewritten source ID with the same effective
    -- metadata need not disturb an idle desktop.
    SELECT array_agg(changed.workspace_id) INTO targets FROM (
      SELECT r.workspace_id
      FROM (VALUES (OLD::public.cloud_v2_workspace_repositories), (NEW::public.cloud_v2_workspace_repositories)) AS side(repo)
      CROSS JOIN LATERAL (SELECT (side.repo).*) r
      JOIN public.cloud_v2_workspaces w ON w.id=r.workspace_id AND w.folder IS NOT NULL AND NOT w.source_pending
      LEFT JOIN public.cloud_v2_github_sources s ON s.workspace_id=r.workspace_id AND s.source_repository=lower(r.repository)
      LEFT JOIN public.cloud_v2_github_workspace_repositories g ON g.workspace_id=r.workspace_id AND g.repository_id=coalesce(r.repository_id,s.repository_id)
      LEFT JOIN public.cloud_workspace_environment_repository_pins ep ON ep.workspace_id=r.workspace_id AND ep.repository_id=coalesce(r.repository_id,s.repository_id)
      WHERE r.position > 0
      GROUP BY r.workspace_id
      HAVING count(*) = 1 OR count(DISTINCT ROW(r.position,coalesce(g.canonical_repository,r.repository),r.folder,r.branch,r.base_branch,r.setup_status,
        CASE WHEN g.checkout_boot_id IS NOT NULL THEN ROW(g.repository_id,g.branch,coalesce(g.base_branch,r.base_branch),g.head_sha,g.pr_number,g.pr_state,g.pr_url) END,
        CASE WHEN w.execution_mode <> 'active' THEN ep.report_state END, CASE WHEN w.execution_mode <> 'active' THEN ep.report_error END)) > 1
    ) changed;
  ELSE
    -- A mutation lease can create metadata before the first checkout. Compare
    -- its effective name with the repository's fallback name. PR/head fields
    -- appear only when the workspace has a reported checkout of this source.
    SELECT array_agg(DISTINCT changed.workspace_id) INTO targets FROM (
      SELECT r.workspace_id, r.position
      FROM public.cloud_v2_workspace_repositories r
      JOIN public.cloud_v2_workspaces w ON w.id=r.workspace_id AND w.folder IS NOT NULL AND NOT w.source_pending
      LEFT JOIN public.cloud_v2_github_sources s ON s.workspace_id=r.workspace_id AND s.source_repository=lower(r.repository)
      CROSS JOIN (VALUES (OLD::public.cloud_v2_github_workspace_repositories), (NEW::public.cloud_v2_github_workspace_repositories)) AS side(metadata)
      LEFT JOIN LATERAL (SELECT (side.metadata).*) g
        ON g.workspace_id=r.workspace_id AND g.repository_id=coalesce(r.repository_id,s.repository_id)
      WHERE r.position > 0 AND (r.workspace_id,coalesce(r.repository_id,s.repository_id)) IN
        ((OLD.workspace_id,OLD.repository_id),(NEW.workspace_id,NEW.repository_id))
      GROUP BY r.workspace_id, r.position
      HAVING count(DISTINCT ROW(coalesce(g.canonical_repository,r.repository),CASE WHEN g.checkout_boot_id IS NOT NULL
        THEN ROW(g.branch,coalesce(g.base_branch,r.base_branch),g.head_sha,g.pr_number,g.pr_state,g.pr_url) END)) > 1
    ) changed;
  END IF;

  IF TG_TABLE_NAME IN ('cloud_v2_workspace_repositories','cloud_v2_github_workspace_repositories') THEN
    seen := coalesce(nullif(current_setting('zeros.project_catalog_hints', true), '')::uuid[], '{}');
  END IF;
  WITH published AS (
    INSERT INTO public.security_events(kind,org_id,payload)
      SELECT 'organization.data_changed',w.org_id,jsonb_build_object('resource','cloud_workspace','workspaceId',w.id,'change','document')
      FROM public.cloud_v2_workspaces w JOIN public.organizations o ON o.id=w.org_id
      WHERE w.id=ANY(targets) AND w.state <> 'deleted' AND (seen IS NULL OR NOT w.id=ANY(seen))
      RETURNING (payload->>'workspaceId')::uuid AS id
  ) SELECT array_agg(id) INTO sent FROM published;
  IF seen IS NOT NULL AND sent IS NOT NULL THEN PERFORM set_config('zeros.project_catalog_hints',(seen || sent)::text,true); END IF;
  RETURN NULL;
END;
$$;
-- zeros-expand-exception: privilege-tightening Only catalog table triggers call the new function
REVOKE ALL ON FUNCTION notify_cloud_project_catalog_change() FROM PUBLIC;

CREATE TRIGGER catalog_project_name AFTER UPDATE OF name ON cloud_projects
  FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name) EXECUTE FUNCTION notify_cloud_project_catalog_change();
CREATE TRIGGER catalog_project_delete AFTER DELETE ON cloud_projects
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_project_catalog_change();
CREATE TRIGGER catalog_workspace_project AFTER UPDATE OF project_id ON cloud_v2_workspaces
  FOR EACH ROW WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id) EXECUTE FUNCTION notify_cloud_project_catalog_change();

CREATE TRIGGER catalog_secondary_insert AFTER INSERT ON cloud_v2_workspace_repositories
  FOR EACH ROW WHEN (NEW.position > 0) EXECUTE FUNCTION notify_cloud_project_catalog_change();
CREATE TRIGGER catalog_secondary_delete AFTER DELETE ON cloud_v2_workspace_repositories
  FOR EACH ROW WHEN (OLD.position > 0) EXECUTE FUNCTION notify_cloud_project_catalog_change();
CREATE TRIGGER catalog_secondary_update AFTER UPDATE OF workspace_id,position,repository,repository_id,folder,branch,base_branch,setup_status
  ON cloud_v2_workspace_repositories FOR EACH ROW WHEN ((OLD.position > 0 OR NEW.position > 0) AND
    ROW(OLD.workspace_id,OLD.position,OLD.repository,OLD.repository_id,OLD.folder,OLD.branch,OLD.base_branch,OLD.setup_status)
    IS DISTINCT FROM ROW(NEW.workspace_id,NEW.position,NEW.repository,NEW.repository_id,NEW.folder,NEW.branch,NEW.base_branch,NEW.setup_status))
  EXECUTE FUNCTION notify_cloud_project_catalog_change();

CREATE TRIGGER catalog_secondary_github_insert AFTER INSERT ON cloud_v2_github_workspace_repositories
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_project_catalog_change();
CREATE TRIGGER catalog_secondary_github_delete AFTER DELETE ON cloud_v2_github_workspace_repositories
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_project_catalog_change();
CREATE TRIGGER catalog_secondary_github_update AFTER UPDATE OF workspace_id,repository_id,canonical_repository,checkout_boot_id,
    branch,base_branch,head_sha,pr_number,pr_state,pr_url ON cloud_v2_github_workspace_repositories
  FOR EACH ROW WHEN (
    ROW(OLD.workspace_id,OLD.repository_id,OLD.canonical_repository,OLD.checkout_boot_id IS NOT NULL,
      CASE WHEN OLD.checkout_boot_id IS NOT NULL THEN ROW(OLD.branch,OLD.base_branch,OLD.head_sha,OLD.pr_number,OLD.pr_state,OLD.pr_url) END)
    IS DISTINCT FROM ROW(NEW.workspace_id,NEW.repository_id,NEW.canonical_repository,NEW.checkout_boot_id IS NOT NULL,
      CASE WHEN NEW.checkout_boot_id IS NOT NULL THEN ROW(NEW.branch,NEW.base_branch,NEW.head_sha,NEW.pr_number,NEW.pr_state,NEW.pr_url) END))
  EXECUTE FUNCTION notify_cloud_project_catalog_change();

CREATE TRIGGER catalog_secondary_environment_insert AFTER INSERT ON cloud_workspace_environment_repository_pins
  FOR EACH ROW WHEN (NEW.report_state IS NOT NULL) EXECUTE FUNCTION notify_cloud_project_catalog_change();
CREATE TRIGGER catalog_secondary_environment_delete AFTER DELETE ON cloud_workspace_environment_repository_pins
  FOR EACH ROW WHEN (OLD.report_state IS NOT NULL) EXECUTE FUNCTION notify_cloud_project_catalog_change();
CREATE TRIGGER catalog_secondary_environment_update AFTER UPDATE OF report_state,report_error ON cloud_workspace_environment_repository_pins
  FOR EACH ROW WHEN (ROW(OLD.report_state,OLD.report_error) IS DISTINCT FROM ROW(NEW.report_state,NEW.report_error))
  EXECUTE FUNCTION notify_cloud_project_catalog_change();
