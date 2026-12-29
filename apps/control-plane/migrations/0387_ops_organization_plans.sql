-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- The revision survives a removal. No history row or actor is exposed.
CREATE FUNCTION organization_plan_revision(target_org uuid) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF public.app_is_system() IS NOT TRUE THEN
    RAISE EXCEPTION 'system context required' USING ERRCODE='42501';
  END IF;
  RETURN (SELECT count(*) FROM public.organization_plan_changes WHERE org_id=target_org);
END;
$$;

-- Owners may change later. Report changes without withdrawing an existing assignment.
CREATE FUNCTION organization_internal_issue(target_org uuid) RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN count(*)=0 THEN 'no_active_owner'
    WHEN NOT bool_and(coalesce(u.staff_role IN ('platform_owner','developer'),false)) THEN 'owner_not_staff' END
  FROM public.organization_members m JOIN public.users u ON u.id=m.user_id
  WHERE m.org_id=target_org AND m.role='owner' AND u.auth_status='active' AND u.deleted_at IS NULL
$$;

-- zeros-expand-exception: plan-removal Only an explicit operator request can remove an assignment at runtime.
CREATE FUNCTION set_organization_plan(target_org uuid, proposed public.organization_plan_id,
    until_at timestamptz, expected_revision bigint, change_reason text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  previous_reason text;
  assigned boolean;
  current_revision bigint;
BEGIN
  IF current_setting('app.organization_plan_ops',true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'plan operations disabled' USING ERRCODE='42501';
  END IF;
  IF public.app_is_system() IS NOT TRUE THEN
    RAISE EXCEPTION 'system context required' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM public.users WHERE id=public.app_current_user()
    AND staff_role='platform_owner' AND auth_status='active' AND deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'operator required' USING ERRCODE='42501'; END IF;

  PERFORM 1 FROM public.organizations WHERE id=target_org AND deleted_at IS NULL AND lifecycle_status='active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'organization unavailable' USING ERRCODE='P0002'; END IF;
  PERFORM 1 FROM public.organization_plans WHERE org_id=target_org FOR UPDATE;
  assigned := FOUND;
  current_revision := public.organization_plan_revision(target_org);
  IF expected_revision IS DISTINCT FROM current_revision THEN
    RAISE EXCEPTION 'plan revision changed' USING ERRCODE='P5001';
  END IF;
  IF proposed='internal' AND public.organization_internal_issue(target_org) IS NOT NULL THEN
    RAISE EXCEPTION 'internal plan unavailable' USING ERRCODE='P5002';
  END IF;
  IF nullif(btrim(change_reason),'') IS NULL OR length(change_reason)>512 OR
      (until_at IS NOT NULL AND (proposed IS NULL OR until_at<=clock_timestamp() OR NOT isfinite(until_at))) THEN
    RAISE EXCEPTION 'invalid plan change' USING ERRCODE='22023';
  END IF;
  previous_reason := current_setting('app.organization_plan_reason',true);
  PERFORM set_config('app.organization_plan_reason',change_reason,true);
  IF proposed IS NULL THEN
    DELETE FROM public.organization_plans WHERE org_id=target_org;
  ELSIF assigned THEN
    UPDATE public.organization_plans SET plan=proposed,valid_from=now(),valid_until=until_at WHERE org_id=target_org;
  ELSE
    INSERT INTO public.organization_plans(org_id,plan,valid_until,revision)
      VALUES(target_org,proposed,until_at,current_revision+1);
  END IF;
  PERFORM set_config('app.organization_plan_reason',coalesce(previous_reason,''),true);
  RETURN public.organization_plan_revision(target_org);
END;
$$;

-- zeros-expand-exception: privilege-tightening Limit the new operator functions to the application role.
REVOKE ALL ON FUNCTION organization_plan_revision(uuid), organization_internal_issue(uuid), set_organization_plan(uuid,organization_plan_id,timestamptz,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION organization_plan_revision(uuid), organization_internal_issue(uuid), set_organization_plan(uuid,organization_plan_id,timestamptz,bigint,text) TO zeros_app;
