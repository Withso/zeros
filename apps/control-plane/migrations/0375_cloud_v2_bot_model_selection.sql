-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Down after draining choices: restore the trigger body from 0334, then drop
-- bot_delivery_choice and its function. Leave nullable columns for rollback.
ALTER TABLE cloud_v2_bot_queue ADD COLUMN choice jsonb, ADD COLUMN blocked_reason text;
ALTER TABLE cloud_v2_bot_turns ADD COLUMN choice jsonb, ADD COLUMN request_hash text, ADD COLUMN handoff text;
ALTER TABLE cloud_v2_bot_turns ADD CONSTRAINT bot_handoff_size
  CHECK (handoff IS NULL OR (reply IS NULL AND octet_length(handoff)<=32768)) NOT VALID;

-- Old servers retire a queued message and insert its turn in the same transaction.
-- Reject a missing or different choice so that transaction leaves the queue intact.
CREATE FUNCTION cloud_v2_bot_delivery_choice() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM cloud_v2_bot_queue q WHERE q.bot_id=NEW.bot_id AND q.id=NEW.id
      AND q.choice IS NOT NULL AND q.choice IS DISTINCT FROM NEW.choice) THEN
    RAISE EXCEPTION 'Bot choice changed' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER bot_delivery_choice BEFORE INSERT ON cloud_v2_bot_turns
  FOR EACH ROW EXECUTE FUNCTION cloud_v2_bot_delivery_choice();

-- zeros-expand-exception: bot-model-selection The existing trigger still rejects all identity and receipt changes. Old servers never set the revision guard.
CREATE OR REPLACE FUNCTION cloud_v2_bot_identity_immutable() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  editable constant text[] := ARRAY['agent','model','effort','fast','revision','updated_at'];
  machine uuid;
  retry_id text;
BEGIN
  IF NOT app_is_system() OR OLD.owner_user_id IS DISTINCT FROM app_current_user()
     OR OLD.org_id::text IS DISTINCT FROM current_setting('app.bot_org_id',true)
     OR current_setting('app.bot_model_change',true) IS DISTINCT FROM (OLD.id::text || ':' || OLD.revision::text)
     OR NEW.revision <> OLD.revision + 1 OR OLD.lifecycle <> 'active'
     OR (to_jsonb(NEW) - editable) IS DISTINCT FROM (to_jsonb(OLD) - editable)
     OR NEW.agent NOT IN ('claude','cursor')
  THEN
    RAISE EXCEPTION 'Bot identity is immutable' USING ERRCODE = '42501';
  END IF;

  -- Profiles predating the explicit binding still use their first turn.
  machine := coalesce(OLD.parent_workspace_id,
    (SELECT workspace_id FROM cloud_v2_bot_turns WHERE bot_id=OLD.id AND ordinal=1));
  IF nullif(current_setting('app.bot_retry_turn',true),'') IS NOT NULL THEN
    SELECT t.id::text INTO retry_id FROM cloud_v2_bot_turns t JOIN cloud_v2_workspaces w ON w.id=t.workspace_id
      JOIN cloud_v2_prompt_outbox p ON p.workspace_id=w.id AND p.chat_id=t.chat_id::text AND p.user_message_id=t.id::text
      WHERE t.bot_id=OLD.id AND t.id::text=current_setting('app.bot_retry_turn',true)
        AND t.ordinal=(SELECT max(ordinal) FROM cloud_v2_bot_turns WHERE bot_id=OLD.id)
        AND w.id=machine AND w.bot_parent->>'chatId'=t.chat_id::text AND w.state='failed'
        AND t.reply IS NULL AND p.begun_at IS NULL AND p.cancel_cause IS NULL
        AND (p.start_failed OR (p.state IN ('queued','inboxed') AND NOT p.cancel_requested));
    IF retry_id IS NULL THEN RAISE EXCEPTION 'Bot retry changed' USING ERRCODE = '42501'; END IF;
  END IF;
  IF retry_id IS NULL AND EXISTS (SELECT 1 FROM cloud_v2_bot_queue WHERE bot_id=OLD.id AND message IS NOT NULL)
     AND (
       EXISTS (SELECT 1 FROM cloud_v2_bot_queue WHERE bot_id=OLD.id AND message IS NOT NULL AND editing)
       OR NOT EXISTS (
         SELECT 1 FROM (SELECT id,choice FROM cloud_v2_bot_queue WHERE bot_id=OLD.id
           AND message IS NOT NULL ORDER BY position LIMIT 1) q
         WHERE q.id::text=current_setting('app.bot_queue_head',true)
           AND q.choice=jsonb_build_object('agent',NEW.agent,'model',NEW.model,'effort',NEW.effort,'fast',NEW.fast)
       )
     ) THEN
    RAISE EXCEPTION 'Bot queue changed' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM cloud_v2_workspaces w
    WHERE w.id=machine AND (
      w.org_id=OLD.org_id AND w.creator_user_id=OLD.owner_user_id AND w.private_owner_user_id=OLD.owner_user_id
      AND w.bot_parent->>'id'=OLD.id::text
      AND w.bot_parent->>'chatId'=coalesce(OLD.parent_chat_id,
        (SELECT chat_id FROM cloud_v2_bot_turns WHERE bot_id=OLD.id AND ordinal=1))::text
      AND w.execution_mode<>'active' AND w.project_id IS NOT DISTINCT FROM OLD.project_id
      AND w.archived_at IS NULL AND (
        w.state IN ('running','starting','stopping','stopped','failed','deleted')
        OR (w.state='creating' AND NEW.agent=OLD.agent AND NEW.fast=OLD.fast)
      )
    ) IS NOT TRUE
  ) OR EXISTS (
    SELECT 1 FROM cloud_v2_prompt_outbox p WHERE p.workspace_id=machine
      AND p.state IN ('queued','inboxed','dispatching','accepted')
      AND (NOT p.cancel_requested OR p.cancel_cause IS DISTINCT FROM 'user')
      AND p.user_message_id IS DISTINCT FROM retry_id
  ) THEN
    RAISE EXCEPTION 'Bot is not idle' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
