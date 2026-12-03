-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- One notice per chat per committed transaction that advanced its history
-- revision (account-stream-v1): identifiers and that revision, never content.
-- Same signature, return value and cache writes as 0252.
-- zeros-expand-exception: history-notice Adds only a pg_notify of identifiers after the 0252 cache advance
CREATE OR REPLACE FUNCTION advance_cloud_history_cache(target_workspace uuid,target_chat text,reset_index boolean,inserted_ord bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE current_revision bigint; current_txid bigint := txid_current(); cached public.cloud_v2_history_cache%ROWTYPE;
  previous_system text := current_setting('app.system',true); previous_protocol text := current_setting('app.cloud_execution_protocol',true);
BEGIN
  PERFORM set_config('app.system','on',true),set_config('app.cloud_execution_protocol','1',true);
  SELECT * INTO cached FROM public.cloud_v2_history_cache WHERE workspace_id=target_workspace AND chat_id=target_chat;
  IF cached.last_txid=current_txid AND (inserted_ord IS NULL OR inserted_ord<=cached.last_ord)
    AND (cached.resync_revision=cached.revision OR (NOT reset_index AND (inserted_ord IS NULL OR inserted_ord>cached.base_ord))) THEN
    PERFORM set_config('app.system',coalesce(previous_system,''),true),set_config('app.cloud_execution_protocol',coalesce(previous_protocol,''),true);
    RETURN cached.revision;
  END IF;
  INSERT INTO public.cloud_v2_history_cache(workspace_id,chat_id,revision,resync_revision,last_txid,last_ord,base_ord)
    SELECT target_workspace,target_chat,1,1,current_txid,coalesce(m.ord,0),coalesce(m.ord,0)
    FROM public.cloud_v2_workspaces w LEFT JOIN LATERAL (
      SELECT ord FROM public.cloud_v2_messages WHERE workspace_id=w.id AND chat_id=target_chat ORDER BY ord DESC LIMIT 1) m ON true
    WHERE w.id=target_workspace
    ON CONFLICT (workspace_id,chat_id) DO UPDATE SET
      revision=cloud_v2_history_cache.revision+(cloud_v2_history_cache.last_txid<>current_txid)::integer,
      resync_revision=CASE WHEN reset_index OR inserted_ord<=CASE WHEN cloud_v2_history_cache.last_txid=current_txid
          THEN cloud_v2_history_cache.base_ord ELSE cloud_v2_history_cache.last_ord END
        THEN cloud_v2_history_cache.revision+(cloud_v2_history_cache.last_txid<>current_txid)::integer
        ELSE cloud_v2_history_cache.resync_revision END,
      base_ord=CASE WHEN cloud_v2_history_cache.last_txid=current_txid THEN cloud_v2_history_cache.base_ord ELSE cloud_v2_history_cache.last_ord END,
      last_txid=current_txid,last_ord=greatest(cloud_v2_history_cache.last_ord,EXCLUDED.last_ord)
    RETURNING revision INTO current_revision;
  -- account-stream-v1: once per chat per transaction, at the advance that
  -- created the row or first moved its revision. NULL means the workspace row
  -- is gone (a cascade), which announces nothing. A rollback discards it.
  IF current_revision IS NOT NULL AND cached.last_txid IS DISTINCT FROM current_txid THEN
    PERFORM pg_notify('zeros_cloud_v2_history',json_build_object('workspaceId',target_workspace,'chatId',target_chat,
      'revision',current_revision)::text);
  END IF;
  PERFORM set_config('app.system',coalesce(previous_system,''),true),set_config('app.cloud_execution_protocol',coalesce(previous_protocol,''),true);
  RETURN current_revision;
END;
$$;
