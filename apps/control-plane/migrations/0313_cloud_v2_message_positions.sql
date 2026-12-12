-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- History indexes are dense per-chat positions in (ord, msg_id) order. This key lets a range, tail or delta seek a
-- page boundary and count positions from the index alone, instead of sorting and reading every row of the chat.
-- The runner wraps each migration in a transaction, so the build cannot be CONCURRENTLY; it blocks message writes
-- for its duration (under a second for Alpha's table when written). cloud_v2_messages_order is this key's prefix
-- and can be dropped by a later contract migration.
CREATE INDEX cloud_v2_messages_position ON cloud_v2_messages (workspace_id, chat_id, ord, msg_id);
