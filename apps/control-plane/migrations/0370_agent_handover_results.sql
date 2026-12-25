-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- The result of work that an agent in a Cloud workspace handed to a computer comes back by itself: when the work is over and
-- the agent hasn't heard so, its chat goes on with one message for everything that is.
ALTER TABLE agent_handovers
  -- The mode in which the agent handed it on. Null: its end starts nothing, as in every row from before.
  ADD COLUMN returns text CHECK (returns IN ('plan','full')),
  -- When the agent heard of the end, and the message that told it. No message: it had asked itself.
  ADD COLUMN told_at timestamptz,
  ADD COLUMN told_by uuid;
CREATE INDEX agent_handovers_untold ON agent_handovers (ended_at) WHERE returns IS NOT NULL AND told_at IS NULL AND ended_at IS NOT NULL;

-- zeros-expand-exception: widen-check A message can also say that work handed to another place is over
ALTER TABLE cloud_v2_prompt_outbox
  DROP CONSTRAINT cloud_v2_prompt_outbox_sender_credential_kind_check,
  ADD CONSTRAINT cloud_v2_prompt_outbox_sender_credential_kind_check CHECK (sender_credential_kind IN ('api_key','workspace_token','agent_handover','agent_result')) NOT VALID;
