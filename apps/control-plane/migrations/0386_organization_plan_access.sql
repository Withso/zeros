-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Older servers set nothing. A new server explicitly sets an empty string to roll back.
-- Only absence of an effective plan delegates to account rules. Malformed settings fail closed.
CREATE FUNCTION organization_plan_rules(target_org_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  settings text := current_setting('app.organization_plans', true);
  catalogue jsonb;
  chosen text;
  rules jsonb;
BEGIN
  IF nullif(settings, '') IS NULL THEN RETURN NULL; END IF;
  chosen := public.organization_plan_at(target_org_id, now())::text;
  IF chosen IS NULL THEN RETURN NULL; END IF;
  catalogue := settings::jsonb;
  IF NOT (catalogue ?& enum_range(NULL::public.organization_plan_id)::text[]) THEN
    RAISE EXCEPTION 'Incomplete organization plan settings';
  END IF;
  rules := catalogue -> chosen;
  IF jsonb_typeof(rules->'cloud') IS DISTINCT FROM 'boolean'
    OR NOT coalesce(jsonb_typeof(rules->'members')='null' OR
      (jsonb_typeof(rules->'members')='number' AND rules->>'members' ~ '^[1-9][0-9]*$'), false)
  THEN RAISE EXCEPTION 'Invalid organization plan settings'; END IF;
  RETURN jsonb_build_object('id',chosen,'members',rules->'members','cloud',rules->'cloud');
END;
$$;
GRANT EXECUTE ON FUNCTION organization_plan_rules(uuid) TO zeros_app;

-- zeros-expand-exception: organization-cloud Keep Personal rollout and the shared emergency stop in both modes.
CREATE OR REPLACE FUNCTION cloud_organization_enabled(o public.organizations) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN o.is_personal
    THEN coalesce(current_setting('app.cloud_personal', true), '0') = '1'
      AND coalesce((public.organization_plan_rules(o.id)->>'cloud')::boolean, public.account_pro_active(o.created_by))
    ELSE o.cloud_workspaces_allowed AND coalesce((public.organization_plan_rules(o.id)->>'cloud')::boolean, true) END
$$;

-- zeros-expand-exception: organization-seats Retain stored account periods and nonstandard limit reads for callers without a plan.
CREATE OR REPLACE FUNCTION organization_member_seats(
  target_org_id uuid, member_limit integer, free_limit integer
) RETURNS TABLE (user_id uuid, seat text)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE rules jsonb;
BEGIN
  PERFORM public.app_require_system();
  rules := public.organization_plan_rules(target_org_id);
  IF rules IS NOT NULL THEN
    RETURN QUERY SELECT m.user_id, CASE
      WHEN row_number() OVER (ORDER BY (m.role='owner') DESC,m.created_at,m.user_id) > (rules->>'members')::integer THEN 'hold'
      WHEN rules->>'id'='free' THEN 'free' ELSE 'pro' END
      FROM public.organization_members m WHERE m.org_id=target_org_id;
  ELSIF member_limit=10 AND free_limit=5 THEN
    RETURN QUERY SELECT m.user_id,CASE
      WHEN p.user_id IS NULL OR p.hold_periods @> now() THEN 'hold'
      WHEN p.pro_periods @> now() THEN 'pro' ELSE 'free' END
      FROM public.organization_members m LEFT JOIN public.organization_member_seat_periods p
        ON p.org_id=m.org_id AND p.user_id=m.user_id
      WHERE m.org_id=target_org_id;
  ELSE
    RETURN QUERY SELECT s.user_id,s.seat FROM public.organization_member_seats_at(target_org_id,member_limit,free_limit,now()) s;
  END IF;
END;
$$;

-- zeros-expand-exception: organization-seats Use the same ranking for limited plans and retain the old indexed lookup otherwise.
CREATE OR REPLACE FUNCTION organization_member_on_hold(
  target_org_id uuid, target_user_id uuid, member_limit integer, free_limit integer
) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE held boolean; rules jsonb;
BEGIN
  PERFORM public.app_require_system();
  rules := public.organization_plan_rules(target_org_id);
  IF rules IS NOT NULL THEN
    IF rules->>'members' IS NULL THEN RETURN false; END IF;
    RETURN EXISTS(SELECT 1 FROM public.organization_member_seats(target_org_id,member_limit,free_limit) s
      WHERE s.user_id=target_user_id AND s.seat='hold');
  END IF;
  IF member_limit=10 AND free_limit=5 THEN
    SELECT p.hold_periods @> now() INTO held FROM public.organization_member_seat_periods p
      WHERE p.org_id=target_org_id AND p.user_id=target_user_id;
    IF FOUND THEN RETURN held; END IF;
    RETURN EXISTS(SELECT 1 FROM public.organization_members m WHERE m.org_id=target_org_id AND m.user_id=target_user_id);
  END IF;
  RETURN EXISTS(SELECT 1 FROM public.organization_member_seats_at(target_org_id,member_limit,free_limit,now()) s
    WHERE s.user_id=target_user_id AND s.seat='hold');
END;
$$;

-- Agent sign-ins check a live account. Other callers use the transaction's account snapshot.
CREATE FUNCTION organization_cloud_start_allowed(o public.organizations, person uuid, account_allowed boolean)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN public.organization_plan_rules(o.id) IS NULL THEN account_allowed
    ELSE public.cloud_organization_enabled(o)
      AND EXISTS (SELECT 1 FROM public.organization_members m WHERE m.org_id=o.id AND m.user_id=person)
      AND NOT public.organization_member_on_hold(o.id,person,NULL,NULL) END
$$;
GRANT EXECUTE ON FUNCTION organization_cloud_start_allowed(public.organizations,uuid,boolean) TO zeros_app;

-- zeros-expand-exception: plan-recheck Retain every existing deadline and include an earlier plan boundary on new contexts.
CREATE OR REPLACE FUNCTION recheck_cloud_authority_context() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE previous_system text := current_setting('app.system',true);
BEGIN
  PERFORM set_config('app.system','on',true);
  INSERT INTO public.cloud_v2_authority_rechecks(workspace_id,at)
    SELECT w.id,least(clock_timestamp()+interval '10 minutes', NEW.client_token_expires_at,
      CASE WHEN nullif(current_setting('app.organization_plans',true),'') IS NOT NULL
        THEN public.organization_plan_next_boundary(NEW.org_id) END,
      (SELECT min(s.provider_session_expires_at) FROM public.auth_sessions s
        WHERE s.user_id=NEW.user_id AND s.provider='workos' AND s.provider_session_id=NEW.provider_session_id),
      (SELECT min(edge) FROM public.organization_member_seat_periods p CROSS JOIN LATERAL unnest(p.hold_periods) r
        CROSS JOIN LATERAL (VALUES (lower(r)),(upper(r))) v(edge)
        WHERE p.org_id=NEW.org_id AND p.user_id IN (NEW.user_id,(NEW.selection#>>'{payer,userId}')::uuid) AND edge>clock_timestamp()))
    FROM public.cloud_v2_workspaces w JOIN public.cloud_v2_execution_boots b
      ON b.workspace_id=w.id AND b.boot_id=NEW.worker_boot_id AND b.authority_mode='message-authority-v1'
    WHERE w.id=NEW.workspace_id AND w.worker_boot_id=NEW.worker_boot_id;
  PERFORM set_config('app.system',coalesce(previous_system,''),true);
  RETURN NULL;
END;
$$;

-- zeros-expand-exception: plan-recheck Preserve existing insert marks and request the same live check after plan or seat ordering changes.
CREATE OR REPLACE FUNCTION recheck_cloud_authority_heads() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE person uuid; organization uuid; previous_system text := current_setting('app.system',true);
BEGIN
  IF TG_TABLE_NAME IN ('account_entitlements','staff_pro_benefits') THEN
    person := CASE WHEN TG_OP='DELETE' THEN OLD.user_id ELSE NEW.user_id END;
  ELSIF TG_TABLE_NAME='organization_members' THEN organization := NEW.org_id;
  ELSIF TG_TABLE_NAME='organization_plans' THEN organization := CASE WHEN TG_OP='DELETE' THEN OLD.org_id ELSE NEW.org_id END;
  ELSE organization := NEW.id;
  END IF;
  PERFORM set_config('app.system','on',true);
  IF TG_TABLE_NAME='organization_members' AND TG_OP='UPDATE'
    AND NOT EXISTS (SELECT 1 FROM public.organization_plans WHERE org_id=organization) THEN
    PERFORM set_config('app.system',coalesce(previous_system,''),true);
    RETURN NULL;
  END IF;
  INSERT INTO public.cloud_v2_authority_rechecks(workspace_id,at)
    SELECT w.id,clock_timestamp() FROM public.cloud_v2_workspaces w JOIN public.cloud_v2_execution_boots b
      ON b.workspace_id=w.id AND b.boot_id=w.worker_boot_id AND b.authority_mode='message-authority-v1'
    WHERE w.execution_mode='active' AND w.state IN ('creating','starting','running')
      AND (w.org_id=organization OR w.org_id IN (SELECT m.org_id FROM public.organization_members m WHERE m.user_id=person));
  PERFORM set_config('app.system',coalesce(previous_system,''),true);
  RETURN NULL;
END;
$$;

CREATE TRIGGER authority_recheck_plan AFTER INSERT OR DELETE OR UPDATE ON organization_plans
  FOR EACH ROW EXECUTE FUNCTION recheck_cloud_authority_heads();
CREATE TRIGGER authority_recheck_order AFTER UPDATE OF role, created_at ON organization_members
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.created_at IS DISTINCT FROM NEW.created_at)
  EXECUTE FUNCTION recheck_cloud_authority_heads();
