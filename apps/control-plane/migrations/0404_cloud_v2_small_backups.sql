-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Evidence of the optional helper belongs to one boot, like worker_recovery_boot_id.
ALTER TABLE cloud_v2_workspaces ADD COLUMN worker_small_backup_boot_id uuid;
-- Set to 0 with a machine that takes a lost one's place while a save exists.
-- Counts the tries to put it back. NULL when nothing has to come back.
ALTER TABLE cloud_v2_workspaces ADD COLUMN small_restore_tries smallint;

CREATE TABLE cloud_v2_small_backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  format_version smallint NOT NULL DEFAULT 2 CHECK (format_version = 2),
  state text NOT NULL CHECK (state IN ('pending','latest','older','retired')),
  -- Keep a workspace until all its keys are gone. Retired rows keep only
  -- the opaque object address and cleanup timing after workspace erasure.
  live_workspace_id uuid GENERATED ALWAYS AS
    (CASE WHEN state <> 'retired' THEN workspace_id END) STORED
    REFERENCES cloud_v2_workspaces(id) ON DELETE RESTRICT,
  boat_sandbox_id text,
  stop_generation bigint CHECK (stop_generation >= 0),
  access_epoch bigint CHECK (access_epoch >= 0),
  attempt_id uuid,
  upload_until timestamptz NOT NULL,
  made_at timestamptz(3),
  confirmed_at timestamptz,
  expires_at timestamptz,
  retired_at timestamptz,
  key_version integer CHECK (key_version > 0),
  sealed_key bytea CHECK (octet_length(sealed_key) = 32),
  nonce bytea CHECK (octet_length(nonce) = 12),
  auth_tag bytea CHECK (octet_length(auth_tag) = 16),
  ciphertext_sha256 bytea CHECK (octet_length(ciphertext_sha256) = 32),
  ciphertext_bytes integer CHECK (ciphertext_bytes BETWEEN 101 AND 20000000),
  list_bytes integer CHECK (list_bytes > 72 AND list_bytes < ciphertext_bytes - 28),
  CHECK ((state = 'retired') = (retired_at IS NOT NULL)),
  CHECK (CASE WHEN state = 'retired'
    THEN num_nonnulls(boat_sandbox_id, stop_generation, access_epoch, attempt_id, made_at, expires_at) = 0
    ELSE num_nonnulls(boat_sandbox_id, stop_generation, access_epoch, attempt_id, made_at, expires_at) = 6
      AND boat_sandbox_id <> '' AND upload_until >= made_at
    END),
  CHECK (num_nonnulls(confirmed_at, key_version, sealed_key, nonce, auth_tag, ciphertext_sha256, ciphertext_bytes, list_bytes)
    = CASE WHEN state IN ('latest','older') THEN 8 ELSE 0 END)
);

CREATE UNIQUE INDEX cloud_v2_small_backups_latest ON cloud_v2_small_backups(workspace_id) WHERE state = 'latest';
CREATE UNIQUE INDEX cloud_v2_small_backups_older ON cloud_v2_small_backups(workspace_id) WHERE state = 'older';
CREATE UNIQUE INDEX cloud_v2_small_backups_pending ON cloud_v2_small_backups(workspace_id) WHERE state = 'pending';
CREATE INDEX cloud_v2_small_backups_live ON cloud_v2_small_backups(live_workspace_id) WHERE live_workspace_id IS NOT NULL;
CREATE INDEX cloud_v2_small_backups_expiry ON cloud_v2_small_backups(expires_at,id) WHERE state IN ('latest','older');
CREATE INDEX cloud_v2_small_backups_uploads ON cloud_v2_small_backups(upload_until,id) WHERE state IN ('pending','retired');

ALTER TABLE cloud_v2_small_backups ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_small_backups FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_small_backups USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_v2_small_backups TO zeros_app;

-- A workspace purge must also work after rolling the server back. The
-- tombstone outlives the workspace and the last possible in-flight PUT.
CREATE FUNCTION retire_cloud_v2_small_backups() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE previous_system text := current_setting('app.system',true);
BEGIN
  PERFORM set_config('app.system','on',true);
  UPDATE public.cloud_v2_small_backups
     SET state = 'retired', retired_at = clock_timestamp(),
         boat_sandbox_id = NULL, stop_generation = NULL, access_epoch = NULL, attempt_id = NULL,
         made_at = NULL, confirmed_at = NULL, expires_at = NULL,
         key_version = NULL, sealed_key = NULL, nonce = NULL, auth_tag = NULL,
         ciphertext_sha256 = NULL, ciphertext_bytes = NULL, list_bytes = NULL
   WHERE live_workspace_id = OLD.id;
  PERFORM set_config('app.system',coalesce(previous_system,''),true);
  RETURN OLD;
END;
$$;
-- zeros-expand-exception: privilege-tightening Keep the new key retirement function private to its triggers.
REVOKE ALL ON FUNCTION retire_cloud_v2_small_backups() FROM PUBLIC;
CREATE TRIGGER cloud_v2_small_backups_before_purge BEFORE DELETE ON cloud_v2_workspaces
  FOR EACH ROW EXECUTE FUNCTION retire_cloud_v2_small_backups();

-- Follow the existing workspace ownership decision, including a shared workspace
-- that survives its creator's account. The purge trigger also covers old servers.
CREATE TRIGGER cloud_v2_small_backups_on_deletion AFTER UPDATE OF state ON cloud_v2_workspaces
  FOR EACH ROW WHEN (NEW.state IN ('deleting','deleted') AND OLD.state IS DISTINCT FROM NEW.state)
  EXECUTE FUNCTION retire_cloud_v2_small_backups();

-- This is a cancellation hint only. The row lock at publication checks the
-- durable restart and prompt intents again, including across server restarts.
CREATE FUNCTION cancel_cloud_v2_small_backup() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE workspace uuid;
BEGIN
  IF TG_TABLE_NAME = 'cloud_v2_workspaces' THEN
    workspace := NEW.id;
  ELSE
    SELECT id INTO workspace FROM public.cloud_v2_workspaces
      WHERE id=NEW.workspace_id AND state='stopping' AND worker_small_backup_boot_id=worker_boot_id;
  END IF;
  IF workspace IS NOT NULL AND pg_notification_queue_usage() < 0.5 THEN
    PERFORM pg_notify('zeros_cloud_v2_backup_wake', workspace::text);
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;
CREATE TRIGGER cloud_v2_small_backup_restart AFTER UPDATE OF restart_stop_generation ON cloud_v2_workspaces
  FOR EACH ROW WHEN (NEW.state='stopping' AND NEW.restart_stop_generation=NEW.stop_generation
    AND NEW.worker_small_backup_boot_id=NEW.worker_boot_id)
  EXECUTE FUNCTION cancel_cloud_v2_small_backup();
CREATE TRIGGER cloud_v2_small_backup_prompt AFTER INSERT OR UPDATE OF wake_after_stop ON cloud_v2_prompt_outbox
  FOR EACH ROW WHEN (NEW.wake_after_stop) EXECUTE FUNCTION cancel_cloud_v2_small_backup();
