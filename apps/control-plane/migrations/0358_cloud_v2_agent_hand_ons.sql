-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- How often agents have handed work on to this chat since a person wrote, and when that person did.
ALTER TABLE cloud_v2_prompt_chats
  ADD COLUMN agent_hand_ons integer NOT NULL DEFAULT 0 CHECK (agent_hand_ons >= 0),
  ADD COLUMN person_wrote_at timestamptz;
-- What one person's agents sent within the last hour.
CREATE INDEX cloud_v2_prompts_from_agents ON cloud_v2_prompt_outbox(creator_user_id, created_at) WHERE sender_credential_kind = 'workspace_token';
