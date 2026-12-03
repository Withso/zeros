-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- One notice per receipt change that advanced the conversation's queue
-- revision in this transaction. Identical payloads collapse within a
-- transaction, so a revision-only notice is sent once per conversation.
-- Payloads carry identifiers and status only, never message content.
-- Trigger names sort after the 0252 cache triggers on the same tables, so
-- the cache row already holds this transaction's revision.
CREATE FUNCTION notify_cloud_v2_prompt_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE target record; queue record; changed boolean;
  previous_system text := current_setting('app.system',true); previous_protocol text := current_setting('app.cloud_execution_protocol',true);
BEGIN
  IF TG_OP='UPDATE' THEN
    IF TG_TABLE_NAME='cloud_v2_prompt_chats' THEN
      IF (OLD.workspace_id,OLD.chat_id,OLD.epoch) IS NOT DISTINCT FROM (NEW.workspace_id,NEW.chat_id,NEW.epoch) THEN RETURN NULL; END IF;
    ELSE
      IF (OLD.workspace_id,OLD.chat_id,OLD.creator_user_id,OLD.sequence,OLD.receipt,OLD.payload,OLD.state,OLD.cancel_requested)
        IS NOT DISTINCT FROM (NEW.workspace_id,NEW.chat_id,NEW.creator_user_id,NEW.sequence,NEW.receipt,NEW.payload,NEW.state,NEW.cancel_requested) THEN RETURN NULL; END IF;
    END IF;
  END IF;
  PERFORM set_config('app.system','on',true),set_config('app.cloud_execution_protocol','1',true);
  FOR target IN
    SELECT DISTINCT workspace_id,chat_id FROM (VALUES
      (CASE WHEN TG_OP<>'INSERT' THEN OLD.workspace_id END,CASE WHEN TG_OP<>'INSERT' THEN OLD.chat_id END),
      (CASE WHEN TG_OP<>'DELETE' THEN NEW.workspace_id END,CASE WHEN TG_OP<>'DELETE' THEN NEW.chat_id END)) AS keys(workspace_id,chat_id)
      WHERE workspace_id IS NOT NULL ORDER BY workspace_id,chat_id
  LOOP
    SELECT s.revision,s.last_txid,coalesce(c.epoch,0)::text AS epoch INTO queue
      FROM public.cloud_v2_prompt_cache s
      LEFT JOIN public.cloud_v2_prompt_chats c ON c.workspace_id=s.workspace_id AND c.chat_id=s.chat_id
      WHERE s.workspace_id=target.workspace_id AND s.chat_id=target.chat_id;
    IF NOT FOUND OR queue.last_txid<>txid_current() THEN CONTINUE; END IF;
    changed := false;
    IF TG_TABLE_NAME='cloud_v2_prompt_outbox' AND TG_OP<>'DELETE' THEN
      IF (NEW.workspace_id,NEW.chat_id)=(target.workspace_id,target.chat_id) THEN
        IF TG_OP='INSERT' THEN changed := true;
        ELSE changed := (OLD.workspace_id,OLD.chat_id,OLD.state,OLD.cancel_requested)
          IS DISTINCT FROM (NEW.workspace_id,NEW.chat_id,NEW.state,NEW.cancel_requested);
        END IF;
      END IF;
    END IF;
    IF changed THEN
      PERFORM pg_notify('zeros_cloud_v2_prompt_receipts',json_build_object('workspaceId',target.workspace_id,'chatId',target.chat_id,
        'revision',queue.revision,'epoch',queue.epoch,'userMessageId',NEW.user_message_id,'sequence',NEW.sequence::text,
        'state',NEW.state,'cancelRequested',NEW.cancel_requested)::text);
    ELSE
      PERFORM pg_notify('zeros_cloud_v2_prompt_receipts',json_build_object('workspaceId',target.workspace_id,'chatId',target.chat_id,
        'revision',queue.revision,'epoch',queue.epoch)::text);
    END IF;
  END LOOP;
  PERFORM set_config('app.system',coalesce(previous_system,''),true),set_config('app.cloud_execution_protocol',coalesce(previous_protocol,''),true);
  RETURN NULL;
END;
$$;
-- zeros-expand-exception: privilege-tightening Removes PUBLIC EXECUTE only from the new receipt notice function
REVOKE ALL ON FUNCTION notify_cloud_v2_prompt_receipt() FROM PUBLIC;

CREATE TRIGGER cloud_v2_prompt_receipts AFTER INSERT OR UPDATE OR DELETE ON cloud_v2_prompt_outbox
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_prompt_receipt();
CREATE TRIGGER cloud_v2_prompt_chat_receipts AFTER INSERT OR UPDATE OR DELETE ON cloud_v2_prompt_chats
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_prompt_receipt();
