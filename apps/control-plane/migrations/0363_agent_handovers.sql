-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Work that an agent in a Cloud workspace hands to an agent on one of the person's computers (CLOUD_V2_AGENT_HANDOVERS).
-- The document and the result are sealed. The document goes as soon as nobody can be offered it any more, the result 24
-- hours after the end, the row 30 days after it.
CREATE TABLE agent_handovers (
  -- The sender's own number for it, kept on both sides.
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES cloud_v2_workspaces(id) ON DELETE CASCADE,
  chat_id text NOT NULL CHECK (char_length(chat_id) BETWEEN 1 AND 100),
  machine_id uuid NOT NULL REFERENCES remote_machines(id) ON DELETE CASCADE,
  input_sha256 bytea NOT NULL CHECK (octet_length(input_sha256) = 32),
  document jsonb,
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','asking','queued','running','needs_answer',
    'done','failed','refused','denied','no-answer','dropped','stopped')),
  reason text CHECK (char_length(reason) BETWEEN 1 AND 64),
  -- The computer's own count of what it said about this, and a digest of the last one.
  counter integer NOT NULL DEFAULT 0 CHECK (counter >= 0),
  report_sha256 bytea CHECK (octet_length(report_sha256) = 32),
  -- Its number for the open question, the person's signed answer, and the answers it didn't take.
  challenge text CHECK (challenge ~ '^[A-Za-z0-9_-]{43}$'),
  answer jsonb,
  refused_answers jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(refused_answers) = 'array'),
  destination_workspace_id text CHECK (char_length(destination_workspace_id) BETWEEN 1 AND 100),
  destination_chat_id text CHECK (char_length(destination_chat_id) BETWEEN 1 AND 100),
  result jsonb,
  deadline timestamptz NOT NULL,
  delivered_at timestamptz,
  stop_requested_at timestamptz,
  stop_result text CHECK (stop_result IN ('ended','person-since')),
  -- At the end: the computer had it, and never said that it began or that it didn't.
  may_have_started boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  CHECK ((ended_at IS NOT NULL) = (state IN ('done','failed','refused','denied','no-answer','dropped','stopped'))),
  CHECK (document IS NULL OR state IN ('waiting','asking')),
  CHECK ((challenge IS NOT NULL) = (state = 'asking')),
  CHECK (answer IS NULL OR state = 'asking'),
  CHECK (result IS NULL OR state IN ('done','failed')),
  CHECK ((destination_workspace_id IS NULL) = (destination_chat_id IS NULL))
);
CREATE INDEX agent_handovers_person ON agent_handovers (user_id);
CREATE INDEX agent_handovers_chat ON agent_handovers (workspace_id, chat_id);
CREATE INDEX agent_handovers_machine ON agent_handovers (machine_id, created_at);
CREATE INDEX agent_handovers_open ON agent_handovers (deadline) WHERE ended_at IS NULL;
CREATE INDEX agent_handovers_ended ON agent_handovers (ended_at) WHERE ended_at IS NOT NULL;
CREATE INDEX agent_handovers_result ON agent_handovers (ended_at) WHERE result IS NOT NULL;

-- A computer that asks what is new for it. One without a row never did: its Zeros is older.
CREATE TABLE agent_handover_computers (
  machine_id uuid PRIMARY KEY REFERENCES remote_machines(id) ON DELETE CASCADE,
  takes boolean NOT NULL,
  asked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- An agent's question where on a computer its person's agents may work. The names are sealed, and the row goes as soon as
-- they are read, at the latest after a minute.
CREATE TABLE agent_handover_lookups (
  id uuid PRIMARY KEY,
  machine_id uuid NOT NULL REFERENCES remote_machines(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reply jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX agent_handover_lookups_machine ON agent_handover_lookups (machine_id);
CREATE INDEX agent_handover_lookups_person ON agent_handover_lookups (user_id);

CREATE FUNCTION touch_agent_handover() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.revision := OLD.revision + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER agent_handover_touched BEFORE UPDATE ON agent_handovers FOR EACH ROW EXECUTE FUNCTION touch_agent_handover();

-- Wakes the computer that it is for and the chat that waits for it.
CREATE FUNCTION notify_agent_handover() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_notify('zeros_agent_handover', NEW.id::text), pg_notify('zeros_agent_handover', NEW.machine_id::text);
  RETURN NULL;
END;
$$;
CREATE TRIGGER agent_handover_changed AFTER INSERT OR UPDATE ON agent_handovers FOR EACH ROW EXECUTE FUNCTION notify_agent_handover();
CREATE TRIGGER agent_handover_lookup_changed AFTER INSERT OR UPDATE ON agent_handover_lookups FOR EACH ROW EXECUTE FUNCTION notify_agent_handover();

-- A person's Stop of a chat ends what that chat still waits for, in the same transaction. What has begun goes on.
CREATE FUNCTION stop_agent_handovers_of_chat() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.agent_handovers SET stop_requested_at = clock_timestamp()
    WHERE workspace_id = NEW.workspace_id AND chat_id = NEW.chat_id AND state IN ('waiting','asking') AND stop_requested_at IS NULL;
  RETURN NULL;
END;
$$;
CREATE TRIGGER agent_handover_chat_stopped AFTER UPDATE OF stopped_by_person ON cloud_v2_prompt_chats
  FOR EACH ROW WHEN (NEW.stopped_by_person AND NOT OLD.stopped_by_person) EXECUTE FUNCTION stop_agent_handovers_of_chat();

ALTER TABLE agent_handovers ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_handovers FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON agent_handovers USING (app_is_system()) WITH CHECK (app_is_system());
ALTER TABLE agent_handover_computers ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_handover_computers FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON agent_handover_computers USING (app_is_system()) WITH CHECK (app_is_system());
ALTER TABLE agent_handover_lookups ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_handover_lookups FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON agent_handover_lookups USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_handovers, agent_handover_computers, agent_handover_lookups TO zeros_app;
