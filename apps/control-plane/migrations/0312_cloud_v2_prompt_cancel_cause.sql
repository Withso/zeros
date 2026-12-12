-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- cancel_cause: what asked to cancel a message, set with the first cancel_requested and kept after. NULL is a row from
-- before this column or a path that names no cause, read as today's Stop. 'user' is a person's conversation Stop.
-- 'worker_silent' (the silent-worker stop) and 'idle_stop' (the idle or time-cap stop) reach the fence through the
-- stopping transaction's app.prompt_cancel_cause. Like start_failed it changes no public receipt, so it advances no queue
-- revision (0252, 0284 compare named columns).
ALTER TABLE cloud_v2_prompt_outbox ADD COLUMN cancel_cause text,
  ADD CONSTRAINT cloud_v2_prompt_outbox_cancel_cause CHECK (cancel_cause IN ('user','worker_silent','idle_stop')) NOT VALID;

-- zeros-expand-exception: prompt-fence-cancel-cause Records the stopping transaction's cancel cause; what it cancels is unchanged
CREATE OR REPLACE FUNCTION fence_cloud_v2_prompts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.state = 'deleted' THEN
    DELETE FROM public.cloud_v2_prompt_chats WHERE workspace_id = NEW.id;
  ELSIF NEW.access_epoch <> OLD.access_epoch OR NEW.state = 'deleting' THEN
    UPDATE public.cloud_v2_prompt_outbox
      SET state = 'cancelled', cancel_requested = true, payload = NULL, payload_bytes = 0,
          terminal_at = clock_timestamp(), updated_at = clock_timestamp(),
          start_failed = NEW.state = 'failed' OR OLD.state = 'failed' OR (NEW.state = 'stopping'
            AND coalesce(NEW.error_code IN ('execution_first_boot_failed','activation_boot_failed','activation_timeout'), false))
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
          cancel_cause = CASE WHEN cancel_requested THEN cancel_cause
            ELSE nullif(current_setting('app.prompt_cancel_cause', true), '') END,
          updated_at = clock_timestamp()
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  END IF;
  PERFORM pg_notify('zeros_cloud_v2_prompts', NEW.id::text);
  RETURN NEW;
END;
$$;
