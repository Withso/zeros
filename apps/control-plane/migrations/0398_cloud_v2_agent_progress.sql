-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- A separate row keeps observations off the prompt's fan-out triggers.
CREATE TABLE cloud_v2_agent_progress (
  workspace_id uuid NOT NULL,
  user_message_id text NOT NULL,
  worker_boot_id uuid NOT NULL,
  delivery_id uuid NOT NULL,
  progress_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, user_message_id),
  FOREIGN KEY (workspace_id, user_message_id)
    REFERENCES cloud_v2_prompt_outbox(workspace_id, user_message_id) ON DELETE CASCADE
);
ALTER TABLE cloud_v2_agent_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_agent_progress FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_agent_progress USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE ON cloud_v2_agent_progress TO zeros_app;
