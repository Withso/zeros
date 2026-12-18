-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- The prompt chat is erased on both soft and hard deletion of the mirror
-- (0202). Its composite key also fences identically named chats in other VMs.
CREATE TABLE cloud_v2_session_records (
  workspace_id uuid NOT NULL,
  chat_id text NOT NULL,
  sequence integer NOT NULL CHECK (sequence BETWEEN 1 AND 400),
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('artifact.shared','decision.created','decision.resolved')),
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  request_id text NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 128),
  request_hash text NOT NULL CHECK (char_length(request_hash) = 64),
  document jsonb NOT NULL CHECK (jsonb_typeof(document)='object' AND octet_length(document::text)<=65536),
  content text CHECK (octet_length(content) <= 2097152),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, chat_id, sequence),
  UNIQUE (workspace_id, chat_id, id, kind),
  UNIQUE (workspace_id, chat_id, actor_user_id, request_id),
  FOREIGN KEY (workspace_id, chat_id) REFERENCES cloud_v2_prompt_chats(workspace_id, chat_id) ON DELETE CASCADE
);
ALTER TABLE cloud_v2_session_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_session_records FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_session_records USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_v2_session_records TO zeros_app;
