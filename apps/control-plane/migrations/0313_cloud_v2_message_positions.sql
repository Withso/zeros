-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
-- The runner turns statement_timeout off. The build blocks message writes until this migration commits, so a table too
-- large to index within this budget fails the deploy instead of stalling writes.
SET LOCAL statement_timeout = '30s';

-- History indexes are dense per-chat positions in (ord, msg_id) order. This key lets a range, tail or delta seek a
-- page boundary and count positions from the index alone, instead of sorting and reading every row of the chat. The
-- reads are correct without it, only slower. The runner wraps each migration in a transaction, so the build cannot be
-- CONCURRENTLY; an operator can build the same index CONCURRENTLY beforehand, which makes this a no-op.
-- cloud_v2_messages_order is this key's prefix and can be dropped by a later contract migration.
CREATE INDEX IF NOT EXISTS cloud_v2_messages_position ON cloud_v2_messages (workspace_id, chat_id, ord, msg_id);

-- A concurrent build that failed leaves an invalid index of this name, which IF NOT EXISTS would accept.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('public.cloud_v2_messages_position') AND NOT indisvalid) THEN
    RAISE EXCEPTION 'cloud_v2_messages_position is invalid; rebuild it CONCURRENTLY before this migration';
  END IF;
END
$$;
