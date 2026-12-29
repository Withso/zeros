-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Only system transactions may add observations. The application keeps read-only
-- access to the table itself. No observation changes a workspace or its timers.
CREATE FUNCTION cloud_awake_seen(p_workspace uuid, p_boot uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '100ms' AS $$
BEGIN
  IF public.app_is_system() IS NOT TRUE THEN
    RAISE EXCEPTION 'system context required' USING ERRCODE='42501';
  END IF;
  UPDATE public.cloud_awake_periods p SET last_seen_at=clock_timestamp()
    WHERE p.workspace_id=p_workspace AND p.worker_boot_id=p_boot AND p.ended_at IS NULL
      AND (p.last_seen_at IS NULL OR p.last_seen_at <= clock_timestamp() - interval '5 minutes')
      AND EXISTS (SELECT 1 FROM public.cloud_v2_workspaces w
        WHERE w.id=p_workspace AND w.worker_boot_id=p_boot AND w.state='running'
          AND w.archived_at IS NULL AND w.boat_sandbox_id=p.sandbox_id);
  RETURN FOUND;
END;
$$;

-- Boat may have stopped before or after our state change. A late reply must
-- neither cross a newer start nor fall back to an older unmarked period.
CREATE FUNCTION cloud_awake_stopped(p_workspace uuid, p_sandbox text, p_stopped timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '100ms' AS $$
BEGIN
  IF public.app_is_system() IS NOT TRUE THEN
    RAISE EXCEPTION 'system context required' USING ERRCODE='42501';
  END IF;
  UPDATE public.cloud_awake_periods SET boat_stopped_at=p_stopped
    WHERE id=(SELECT id FROM public.cloud_awake_periods
      WHERE workspace_id=p_workspace AND sandbox_id=p_sandbox
      ORDER BY started_at DESC LIMIT 1)
    AND ended_at IS NOT NULL AND boat_stopped_at IS NULL AND p_stopped >= started_at;
  RETURN FOUND;
END;
$$;

-- Bind the Boat read to the exact open period observed before the request.
-- A restart can reuse the same machine, and a handoff can reuse a boot.
CREATE FUNCTION cloud_awake_cpus(p_period uuid, p_sandbox text, p_cpus integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
SET lock_timeout = '100ms' AS $$
BEGIN
  IF public.app_is_system() IS NOT TRUE THEN
    RAISE EXCEPTION 'system context required' USING ERRCODE='42501';
  END IF;
  UPDATE public.cloud_awake_periods SET cpus=p_cpus, cpus_confirmed=true
    WHERE id=p_period AND sandbox_id=p_sandbox AND ended_at IS NULL
      AND NOT cpus_confirmed AND p_cpus IN (2,4,8,16);
  RETURN FOUND;
END;
$$;

-- zeros-expand-exception: privilege-tightening Limit these new observation functions to the application role.
REVOKE ALL ON FUNCTION cloud_awake_seen(uuid,uuid), cloud_awake_stopped(uuid,text,timestamptz), cloud_awake_cpus(uuid,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cloud_awake_seen(uuid,uuid), cloud_awake_stopped(uuid,text,timestamptz), cloud_awake_cpus(uuid,text,integer) TO zeros_app;
