-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
-- The runner turns statement_timeout off. Building the index here blocks message writes until this migration commits,
-- and API writes give up after 5 s (src/db.ts), so the lock wait, the size check and the build together stop at 4 s.
SET LOCAL statement_timeout = '4s';

-- History indexes are dense per-chat positions in (ord, msg_id) order. This key lets a range, tail or delta seek a
-- page boundary and count positions from the index alone, instead of sorting and reading every row of the chat. The
-- reads are correct without it, only slower. cloud_v2_messages_order is this key's prefix and can be dropped by a
-- later contract migration.
--
-- The runner wraps each migration in a transaction, so the build here cannot be CONCURRENTLY. It runs only on a table
-- of at most 50,000 rows, counted exactly: about 0.15 s on a development machine, so a slower database stays well
-- inside 4 s. A larger table, or an index of this name with another definition or left invalid by a failed concurrent
-- build, fails the migration with SQLSTATE 55000 and writes nothing. A check or build that runs out of time or is
-- cancelled, most likely behind another transaction's lock, fails with 55P03: end that transaction and run it again.
-- The runner prints a fixed instruction for each (src/migrate.ts MIGRATION_OPERATOR_INSTRUCTIONS). Production's row
-- count is confirmed before deploy. Build the index outside the migration, which blocks no writes, and run it again;
-- an index with exactly this definition makes this migration a no-op:
--   DROP INDEX CONCURRENTLY IF EXISTS cloud_v2_messages_position;  -- only when one with another definition exists
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS cloud_v2_messages_position ON cloud_v2_messages (workspace_id, chat_id, ord, msg_id);
SELECT set_config('app.system','on',true), set_config('app.cloud_execution_protocol','1',true);
DO $$
DECLARE
  expected CONSTANT text := 'CREATE INDEX cloud_v2_messages_position ON public.cloud_v2_messages USING btree (workspace_id, chat_id, ord, msg_id)';
  remedy CONSTANT text := 'Build it CONCURRENTLY outside the migration, then deploy again: CREATE INDEX CONCURRENTLY IF NOT EXISTS '
    || 'cloud_v2_messages_position ON cloud_v2_messages (workspace_id, chat_id, ord, msg_id)';
  existing regclass := to_regclass('public.cloud_v2_messages_position');
  counted bigint;
BEGIN
  -- The size check counts under the same 4 s, so a lock or a slow read ends in the same refusal as a slow build.
  BEGIN
    IF existing IS NOT NULL THEN
      IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = existing AND indisvalid AND indisready AND indislive)
        OR pg_get_indexdef(existing) IS DISTINCT FROM expected THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'cloud_v2_messages_position exists but is invalid or not ' || expected,
          HINT = 'DROP INDEX CONCURRENTLY cloud_v2_messages_position. ' || remedy;
      END IF;
      RETURN;
    END IF;
    SELECT count(*) INTO counted FROM (SELECT 1 FROM cloud_v2_messages LIMIT 50001) bounded;
    IF counted > 50000 THEN
      RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'cloud_v2_messages has more than 50,000 rows: too many to index without blocking writes',
        HINT = remedy;
    END IF;
    CREATE INDEX cloud_v2_messages_position ON cloud_v2_messages (workspace_id, chat_id, ord, msg_id);
  EXCEPTION WHEN query_canceled THEN
    -- Usually another transaction's lock, rarely a large table's build: its own state, so its own instruction.
    RAISE EXCEPTION USING ERRCODE = '55P03', MESSAGE = 'cloud_v2_messages_position was not checked and built within 4 s, or was cancelled',
      HINT = 'Most likely another transaction''s lock on cloud_v2_messages: end it and run the migration again. Only if it still '
        || 'runs out of time on a large table: ' || remedy;
  END;
END
$$;
SELECT set_config('app.system','',true), set_config('app.cloud_execution_protocol','',true);
