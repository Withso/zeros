-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- In which chat the person wrote whose work this chat does (none: in this one), which chat's agent made it (none: a
-- person), and how far below a chat of the person's. The person is on each message already.
ALTER TABLE cloud_v2_prompt_chats
  ADD COLUMN agent_depth smallint NOT NULL DEFAULT 0 CHECK (agent_depth BETWEEN 0 AND 3),
  ADD COLUMN chain_workspace_id uuid,
  ADD COLUMN chain_chat_id text CHECK (char_length(chain_chat_id) BETWEEN 1 AND 256),
  ADD COLUMN maker_workspace_id uuid,
  ADD COLUMN maker_chat_id text CHECK (char_length(maker_chat_id) BETWEEN 1 AND 256),
  ADD CONSTRAINT cloud_v2_prompt_chats_chain CHECK ((chain_workspace_id IS NULL) = (chain_chat_id IS NULL)),
  ADD CONSTRAINT cloud_v2_prompt_chats_maker CHECK ((maker_workspace_id IS NULL) = (maker_chat_id IS NULL));
-- The chats of one chain, over all workspaces.
CREATE INDEX cloud_v2_prompt_chats_of_chain ON cloud_v2_prompt_chats(chain_workspace_id, chain_chat_id) WHERE chain_chat_id IS NOT NULL;
