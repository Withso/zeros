-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- When a person takes a message in a Cloud chat back, what it handed to a computer starts no turn there any more.
ALTER TABLE agent_handovers
  -- The message whose turn handed it on, and how often the chat had been taken back by then. Null in a row from before.
  ADD COLUMN sent_by uuid,
  ADD COLUMN history_revision bigint;
