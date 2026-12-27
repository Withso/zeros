-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

ALTER TABLE cloud_v2_chats ADD COLUMN closed_at timestamptz;

-- Older instances update the chat JSON alone. Forget the date in that same
-- statement so a second closure cannot inherit it, even before worker replay.
CREATE FUNCTION clear_cloud_chat_closed_at() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.closed_at := NULL;
  RETURN NEW;
END;
$$;

CREATE TRIGGER cloud_chat_clear_closed_at
BEFORE UPDATE OF row, deleted_at ON cloud_v2_chats
FOR EACH ROW WHEN (NEW.closed_at IS NOT NULL AND
  (NEW.deleted_at IS NOT NULL OR NEW.row->'archived' IS DISTINCT FROM 'true'::jsonb))
EXECUTE FUNCTION clear_cloud_chat_closed_at();
