-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- live-v1: each conversation's turn state for the account stream, derived from its prompt outbox by one function and
-- stored with its own revision, so a change no receipt shows (input awaited) costs receipts clients nothing.
-- begun_at: when the worker began the turn. awaiting_input: the worker's report that the turn waits for a person.
-- start_failed: the fence cancelled this message because the workspace failed to start. None changes the public
-- receipt, so none advances the queue revision (0252, 0284 compare named columns).
ALTER TABLE cloud_v2_prompt_outbox ADD COLUMN begun_at timestamptz, ADD COLUMN awaiting_input boolean NOT NULL DEFAULT false,
  ADD COLUMN start_failed boolean NOT NULL DEFAULT false;
-- The seq of the boot's last applied waiting set (live-waiting-v1), reset with the boot like worker_history_sequence.
ALTER TABLE cloud_v2_workspaces ADD COLUMN worker_waiting_sequence bigint NOT NULL DEFAULT 0;

CREATE TABLE cloud_v2_chat_live (
  workspace_id uuid NOT NULL,
  chat_id text NOT NULL,
  revision bigint NOT NULL CHECK (revision >= 0),
  state text NOT NULL CHECK (state IN ('idle','queued','working','waiting','stopping','failed')),
  -- The largest turn the prompt contract allows is 1,676 bytes as text, an interrupted turn: a 256-unit model of control
  -- characters (6 bytes each escaped, 1,538 with quotes), keys and separators (63), a uuid (38), "interrupted" (13), an
  -- agent (8) and a 16-character time. (A failed start has no payload, so no agent or model.) The derivation leaves out
  -- a model that would not fit, so no send is refused for it.
  turn jsonb CHECK (turn IS NULL OR (jsonb_typeof(turn) = 'object' AND octet_length(turn::text) <= 2048)),
  PRIMARY KEY (workspace_id, chat_id),
  FOREIGN KEY (workspace_id, chat_id) REFERENCES cloud_v2_prompt_chats(workspace_id, chat_id) ON DELETE CASCADE
);
ALTER TABLE cloud_v2_chat_live ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_chat_live FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_chat_live USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_v2_chat_live TO zeros_app;

-- The only derivation. The oldest pending message decides; with none, the last message. Agent, model and sender come
-- from that message; a failed start is a message the fence marked when it cancelled it for the failed workspace.
CREATE FUNCTION cloud_v2_chat_live_state(target_workspace uuid, target_chat text) RETURNS TABLE(state text, turn jsonb)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH head AS (
    SELECT p.state,p.cancel_requested,p.awaiting_input,p.begun_at,p.payload,p.creator_user_id FROM public.cloud_v2_prompt_outbox p
    WHERE p.workspace_id=target_workspace AND p.chat_id=target_chat AND p.state IN ('queued','inboxed','dispatching','accepted')
    ORDER BY p.sequence LIMIT 1),
  last AS (
    SELECT p.state,p.payload,p.begun_at,p.creator_user_id,(p.state='cancelled' AND p.start_failed) AS start_failed
    FROM public.cloud_v2_prompt_outbox p
    WHERE p.workspace_id=target_workspace AND p.chat_id=target_chat AND NOT EXISTS (SELECT 1 FROM head)
    ORDER BY p.sequence DESC LIMIT 1),
  pick AS (
    SELECT CASE WHEN h.state IN ('queued','inboxed') THEN 'queued' WHEN h.cancel_requested THEN 'stopping'
        WHEN h.awaiting_input THEN 'waiting' ELSE 'working' END AS state,
      NULL::text AS reason,h.begun_at,h.payload,h.creator_user_id FROM head h
    UNION ALL
    SELECT CASE WHEN l.state IN ('failed','interrupted') OR l.start_failed THEN 'failed' ELSE 'idle' END,
      CASE WHEN l.state IN ('failed','interrupted') THEN l.state WHEN l.start_failed THEN 'start_failed' END,
      l.begun_at,l.payload,l.creator_user_id FROM last l
    UNION ALL
    SELECT 'idle',NULL,NULL,NULL,NULL WHERE NOT EXISTS (SELECT 1 FROM head) AND NOT EXISTS (SELECT 1 FROM last))
  SELECT pick.state,CASE WHEN octet_length(built.turn::text)>2048 THEN nullif(built.turn-'model','{}'::jsonb) ELSE built.turn END
  FROM pick CROSS JOIN LATERAL (SELECT CASE WHEN pick.state='idle' THEN NULL ELSE nullif(jsonb_strip_nulls(jsonb_build_object(
      'startedAt',floor(extract(epoch FROM pick.begun_at)*1000)::bigint,'agentId',pick.payload->>'agentId','model',pick.payload->>'model',
      'userId',pick.creator_user_id,'reason',pick.reason)),'{}'::jsonb) END AS turn) built
$$;

-- The fence (0273) marks what it cancels for a workspace that failed to start, in its same UPDATE, so the state
-- survives the workspace's restart.
-- zeros-expand-exception: prompt-fence-start-failed Marks the messages the fence already cancels for a failed start; what it cancels is unchanged
CREATE OR REPLACE FUNCTION fence_cloud_v2_prompts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.state = 'deleted' THEN
    DELETE FROM public.cloud_v2_prompt_chats WHERE workspace_id = NEW.id;
  ELSIF NEW.access_epoch <> OLD.access_epoch OR NEW.state = 'deleting' THEN
    UPDATE public.cloud_v2_prompt_outbox
      SET state = 'cancelled', cancel_requested = true, payload = NULL, payload_bytes = 0,
          terminal_at = clock_timestamp(), updated_at = clock_timestamp(), start_failed = NEW.state = 'failed'
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  ELSIF NEW.state = 'stopping' AND OLD.state <> 'failed' THEN
    -- Existing explicit workspace Stop also fences sends accepted before it. Only recovery and the auto-heal move a
    -- failed workspace to stopping, never a person's Stop: what was sent before, during a Stop that failed included,
    -- keeps its wake.
    -- A later send may request one wake after this stop finishes.
    UPDATE public.cloud_v2_prompt_chats c SET epoch = epoch + 1
      WHERE workspace_id = NEW.id AND EXISTS (SELECT 1 FROM public.cloud_v2_prompt_outbox p
        WHERE p.workspace_id = c.workspace_id AND p.chat_id = c.chat_id AND p.state IN ('queued','inboxed','dispatching','accepted'));
    UPDATE public.cloud_v2_prompt_outbox
      SET cancel_requested = true, wake_after_stop = false,
          state = CASE WHEN state IN ('queued','inboxed') THEN 'cancelled' ELSE state END,
          terminal_at = CASE WHEN state IN ('queued','inboxed') THEN clock_timestamp() ELSE terminal_at END,
          updated_at = clock_timestamp()
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  END IF;
  PERFORM pg_notify('zeros_cloud_v2_prompts', NEW.id::text);
  RETURN NEW;
END;
$$;

-- After each statement, like the prompt cache (0252) that the same events lock first: one notice per conversation the
-- statement changed. The stored row is the lock (seeded unannounced at revision 0), so a writer waiting on it derives
-- after the earlier one commits. Not deferred: pending trigger events would refuse a later ALTER of the outbox in the
-- same transaction. A conversation a cascade is deleting keeps no state.
CREATE FUNCTION refresh_cloud_v2_chat_live() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE target_workspace uuid; target_chat text; next_state text; next_turn jsonb; stored_state text; stored_turn jsonb; stored_revision bigint;
  previous_system text := current_setting('app.system',true); previous_protocol text := current_setting('app.cloud_execution_protocol',true);
BEGIN
  IF TG_OP='DELETE' THEN target_workspace := OLD.workspace_id; target_chat := OLD.chat_id;
  ELSE target_workspace := NEW.workspace_id; target_chat := NEW.chat_id; END IF;
  PERFORM set_config('app.system','on',true),set_config('app.cloud_execution_protocol','1',true);
  IF EXISTS (SELECT 1 FROM public.cloud_v2_prompt_chats WHERE workspace_id=target_workspace AND chat_id=target_chat) THEN
    SELECT state,turn,revision INTO stored_state,stored_turn,stored_revision FROM public.cloud_v2_chat_live
      WHERE workspace_id=target_workspace AND chat_id=target_chat FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO public.cloud_v2_chat_live(workspace_id,chat_id,revision,state,turn) VALUES(target_workspace,target_chat,0,'idle',NULL)
        ON CONFLICT (workspace_id,chat_id) DO NOTHING;
      SELECT state,turn,revision INTO stored_state,stored_turn,stored_revision FROM public.cloud_v2_chat_live
        WHERE workspace_id=target_workspace AND chat_id=target_chat FOR UPDATE;
    END IF;
    SELECT d.state,d.turn INTO next_state,next_turn FROM public.cloud_v2_chat_live_state(target_workspace,target_chat) d;
    IF (stored_state,stored_turn) IS DISTINCT FROM (next_state,next_turn) THEN
      UPDATE public.cloud_v2_chat_live SET revision=stored_revision+1,state=next_state,turn=next_turn
        WHERE workspace_id=target_workspace AND chat_id=target_chat;
      PERFORM pg_notify('zeros_cloud_v2_live',jsonb_strip_nulls(jsonb_build_object('workspaceId',target_workspace,'chatId',target_chat,
        'revision',stored_revision+1,'state',next_state,'turn',next_turn,
        'transition',CASE WHEN stored_state<>next_state THEN jsonb_build_object('from',stored_state,'to',next_state) END))::text);
    END IF;
  END IF;
  PERFORM set_config('app.system',coalesce(previous_system,''),true),set_config('app.cloud_execution_protocol',coalesce(previous_protocol,''),true);
  RETURN NULL;
END;
$$;
-- zeros-expand-exception: privilege-tightening Removes PUBLIC EXECUTE only from the new live-state trigger function
REVOKE ALL ON FUNCTION refresh_cloud_v2_chat_live() FROM PUBLIC;

CREATE TRIGGER zz_cloud_v2_chat_live AFTER INSERT OR DELETE ON cloud_v2_prompt_outbox
  FOR EACH ROW EXECUTE FUNCTION refresh_cloud_v2_chat_live();
CREATE TRIGGER zz_cloud_v2_chat_live_update AFTER UPDATE OF state, cancel_requested, awaiting_input, begun_at, start_failed ON cloud_v2_prompt_outbox
  FOR EACH ROW
  WHEN ((OLD.state, OLD.cancel_requested, OLD.awaiting_input, OLD.begun_at, OLD.start_failed)
    IS DISTINCT FROM (NEW.state, NEW.cancel_requested, NEW.awaiting_input, NEW.begun_at, NEW.start_failed))
  EXECUTE FUNCTION refresh_cloud_v2_chat_live();
