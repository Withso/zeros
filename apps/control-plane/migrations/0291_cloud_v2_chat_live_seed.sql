-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- live-v1 (0290): the stored state of chats with a message in flight, separate from 0290 so that no outbox lock is held
-- while it runs. At most 2,000 chats, in the pending index's order, so this transaction stays short however many are
-- in flight. A chat beyond the cap corrects itself at its next outbox change, when the trigger stores it. A chat the
-- trigger stored first keeps that row.
SELECT set_config('app.system','on',true), set_config('app.cloud_execution_protocol','1',true);
INSERT INTO cloud_v2_chat_live(workspace_id,chat_id,revision,state,turn)
  SELECT c.workspace_id,c.chat_id,1,d.state,d.turn
  FROM (SELECT DISTINCT workspace_id,chat_id FROM cloud_v2_prompt_outbox WHERE state IN ('queued','inboxed','dispatching','accepted')
    ORDER BY workspace_id,chat_id LIMIT 2000) c
  CROSS JOIN LATERAL cloud_v2_chat_live_state(c.workspace_id,c.chat_id) d
  ON CONFLICT (workspace_id,chat_id) DO NOTHING;
SELECT set_config('app.system','',true), set_config('app.cloud_execution_protocol','',true);
