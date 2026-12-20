-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

ALTER TABLE cloud_v2_bots
  ADD COLUMN lifecycle text NOT NULL DEFAULT 'active',
  ADD COLUMN restore_paused boolean NOT NULL DEFAULT false,
  ADD COLUMN parent_workspace_id uuid,
  ADD COLUMN parent_chat_id uuid,
  ADD COLUMN advance_after uuid,
  ADD CONSTRAINT bot_lifecycle CHECK (lifecycle IN ('active','paused','archived')) NOT VALID,
  ADD CONSTRAINT bot_binding CHECK ((parent_workspace_id IS NULL) = (parent_chat_id IS NULL)) NOT VALID;

-- A signed-in owner can erase only the Bot named by the deletion transaction.
-- The existing system and private-owner policies still apply.
ALTER POLICY cloud_v2_bots_no_delete ON cloud_v2_bots
  USING (id=nullif(current_setting('app.bot_delete_id',true),'')::uuid);

-- An edited or removed request still owns its original retry key. Once it
-- leaves the queue only the hash and disposition are needed for replay.
CREATE TABLE cloud_v2_bot_queue (
  bot_id uuid NOT NULL REFERENCES cloud_v2_bots(id) ON DELETE CASCADE,
  id uuid NOT NULL PRIMARY KEY,
  position bigint GENERATED ALWAYS AS IDENTITY,
  request_id text NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 128),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  message text CHECK (char_length(message) BETWEEN 1 AND 32768),
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  editing boolean NOT NULL DEFAULT false,
  session_id uuid,
  account_revision bigint,
  member_revision bigint,
  member_created_at timestamptz,
  token_expires_at bigint,
  UNIQUE (bot_id,request_id)
);
CREATE INDEX cloud_v2_bot_queue_pending ON cloud_v2_bot_queue(bot_id,position) WHERE message IS NOT NULL;
ALTER TABLE cloud_v2_bot_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_bot_queue FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_bot_queue USING (app_is_system()) WITH CHECK (app_is_system());
CREATE POLICY private_bot ON cloud_v2_bot_queue AS RESTRICTIVE USING (
  EXISTS (SELECT 1 FROM cloud_v2_bots b WHERE b.id=bot_id)
);
GRANT SELECT, INSERT, UPDATE ON cloud_v2_bot_queue TO zeros_app;
