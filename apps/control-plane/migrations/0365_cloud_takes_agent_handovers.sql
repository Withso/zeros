-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Work that an agent on a person's own computer hands to Cloud (AgentHandoverSchema). It is a message like any other. Its
-- sender is the work's number, given by the computer it comes from, so the same work never begins twice.
-- zeros-expand-exception: widen-check A message can also come from work that an agent elsewhere handed over
ALTER TABLE cloud_v2_prompt_outbox
  DROP CONSTRAINT cloud_v2_prompt_outbox_sender_credential_kind_check,
  ADD CONSTRAINT cloud_v2_prompt_outbox_sender_credential_kind_check CHECK (sender_credential_kind IN ('api_key','workspace_token','agent_handover')) NOT VALID;
CREATE UNIQUE INDEX cloud_v2_prompts_handed_over ON cloud_v2_prompt_outbox(sender_credential_id) WHERE sender_credential_kind = 'agent_handover';
-- What agents elsewhere sent for one person within the last hour.
CREATE INDEX cloud_v2_prompts_from_elsewhere ON cloud_v2_prompt_outbox(creator_user_id, created_at) WHERE sender_credential_kind = 'agent_handover';
-- The chat in which the person wrote, when it is on a computer: agentChainId, and the account. Then no chat here is named.
ALTER TABLE cloud_v2_prompt_chats
  ADD COLUMN chain_computer text CHECK (char_length(chain_computer) BETWEEN 1 AND 320),
  ADD CONSTRAINT cloud_v2_prompt_chats_one_chain CHECK (chain_computer IS NULL OR chain_chat_id IS NULL);
CREATE INDEX cloud_v2_prompt_chats_of_computer_chain ON cloud_v2_prompt_chats(chain_computer) WHERE chain_computer IS NOT NULL;
