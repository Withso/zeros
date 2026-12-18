-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A parent remains private even if the Bot or its owner's membership goes away.
ALTER TABLE cloud_v2_workspaces ADD COLUMN bot_parent jsonb;

-- zeros-expand-exception: bot-worker-session Preserve the previous trigger and every invalidation column, adding the private parent predicate used on environment reload.
CREATE OR REPLACE TRIGGER zz_cloud_v2_worker_session AFTER DELETE OR UPDATE ON cloud_v2_workspaces
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('w', 'id', 'id', 'worker_token_hash', 'worker_boot_id', 'state',
    'execution_mode', 'access_epoch', 'login_revision', 'org_id', 'creator_user_id', 'archived_at', 'execution_transition_id',
    'bot_parent');

-- Keep the owner's transcript independent of the worker mirror, outbox compaction
-- and machine retention. Only the owner-scoped service can publish a reply.
CREATE TABLE cloud_v2_bot_turns (
  bot_id uuid NOT NULL REFERENCES cloud_v2_bots(id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  request_id text NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 128),
  id uuid NOT NULL UNIQUE,
  workspace_id uuid NOT NULL,
  chat_id uuid NOT NULL,
  profile_revision integer NOT NULL CHECK (profile_revision > 0),
  message text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 32768),
  sent_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivery_id uuid,
  reply text CHECK (char_length(reply) BETWEEN 1 AND 32768),
  file_name text CHECK (char_length(file_name) BETWEEN 4 AND 118),
  file_markdown text CHECK (char_length(file_markdown) BETWEEN 1 AND 65536),
  replied_at timestamptz,
  CHECK ((reply IS NULL) = (replied_at IS NULL) AND (reply IS NULL) = (delivery_id IS NULL)),
  CHECK ((file_name IS NULL) = (file_markdown IS NULL) AND (file_name IS NULL OR reply IS NOT NULL)),
  PRIMARY KEY (bot_id,ordinal),
  UNIQUE (bot_id,request_id)
);
ALTER TABLE cloud_v2_bot_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_bot_turns FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_bot_turns USING (app_is_system()) WITH CHECK (app_is_system());
CREATE POLICY private_bot ON cloud_v2_bot_turns AS RESTRICTIVE USING (
  EXISTS (SELECT 1 FROM cloud_v2_bots b WHERE b.id=bot_id)
);
GRANT SELECT, INSERT, UPDATE ON cloud_v2_bot_turns TO zeros_app;
