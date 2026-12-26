-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Down: restore the body from 0334 (always raise 42501). No row changes.
-- zeros-expand-exception: bot-model-selection The existing trigger still rejects all identity and receipt changes. Old servers never set the revision guard.
CREATE OR REPLACE FUNCTION cloud_v2_bot_identity_immutable() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  editable constant text[] := ARRAY['agent','model','effort','fast','revision','updated_at'];
  machine uuid;
BEGIN
  IF NOT app_is_system() OR OLD.owner_user_id IS DISTINCT FROM app_current_user()
     OR OLD.org_id::text IS DISTINCT FROM current_setting('app.bot_org_id',true)
     OR current_setting('app.bot_model_change',true) IS DISTINCT FROM (OLD.id::text || ':' || OLD.revision::text)
     OR NEW.revision <> OLD.revision + 1 OR OLD.lifecycle <> 'active'
     OR (to_jsonb(NEW) - editable) IS DISTINCT FROM (to_jsonb(OLD) - editable)
     OR NEW.agent NOT IN ('claude','cursor')
     OR EXISTS (SELECT 1 FROM cloud_v2_bot_queue WHERE bot_id=OLD.id AND message IS NOT NULL)
  THEN
    RAISE EXCEPTION 'Bot identity is immutable' USING ERRCODE = '42501';
  END IF;

  -- Profiles predating the explicit binding still use their first turn.
  machine := coalesce(OLD.parent_workspace_id,
    (SELECT workspace_id FROM cloud_v2_bot_turns WHERE bot_id=OLD.id AND ordinal=1));
  IF EXISTS (
    SELECT 1 FROM cloud_v2_workspaces w
    WHERE w.id=machine AND (
      w.org_id=OLD.org_id AND w.creator_user_id=OLD.owner_user_id AND w.private_owner_user_id=OLD.owner_user_id
      AND w.bot_parent->>'id'=OLD.id::text AND w.bot_parent->>'agent'=OLD.agent
      AND w.bot_parent->>'chatId'=coalesce(OLD.parent_chat_id,
        (SELECT chat_id FROM cloud_v2_bot_turns WHERE bot_id=OLD.id AND ordinal=1))::text
      AND w.execution_mode<>'active' AND w.project_id IS NOT DISTINCT FROM OLD.project_id
      AND (w.state IN ('failed','deleted') OR (w.state IN ('running','stopped') AND w.archived_at IS NULL))
    ) IS NOT TRUE
  ) OR EXISTS (
    SELECT 1 FROM cloud_v2_prompt_outbox p WHERE p.workspace_id=machine
      AND p.state IN ('queued','inboxed','dispatching','accepted')
  ) THEN
    RAISE EXCEPTION 'Bot is not idle' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
