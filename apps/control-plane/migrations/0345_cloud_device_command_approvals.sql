-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Approving a paired machine's command from the Zeros app (CLOUD_V2_DEVICE_COMMANDS, Dev previews only).
-- `device_challenge`: 32 random bytes the machine made for this request when it first saw it, sent once with
-- `received`. An approver signs it, so a statement fits this one request on this one machine.
-- `approval_*`: the first approver statement, stored as received after this server checked it. The server holds no
-- approver key, so it can relay a statement but never make one; the machine verifies it again before acting.
-- `approval_issued_at` is text: the exact string that was signed, which a timestamp would re-render.
-- `approved_via`: who decided, as the machine reported in its claim (terminal, app or always). Display only.
-- Existing rows and every row an older server writes leave all of them null. The checks hold for each new write and
-- are not rescanned under the table lock.
ALTER TABLE local_command_requests
  ADD COLUMN device_challenge text,
  ADD COLUMN approval_decision text,
  ADD COLUMN approval_key_id text,
  ADD COLUMN approval_issued_at text,
  ADD COLUMN approval_signature text,
  ADD COLUMN approval_at timestamptz,
  ADD COLUMN approved_via text,
  ADD CONSTRAINT local_command_requests_device_challenge
    CHECK (device_challenge IS NULL OR (target_kind = 'machine' AND device_challenge ~ '^[A-Za-z0-9_-]{43}$')) NOT VALID,
  ADD CONSTRAINT local_command_requests_approval
    CHECK ((approval_decision IS NULL AND approval_key_id IS NULL AND approval_issued_at IS NULL AND approval_signature IS NULL
        AND approval_at IS NULL)
      OR (device_challenge IS NOT NULL AND approval_decision IN ('approve','approve_always','deny')
        AND approval_key_id ~ '^[0-9a-f]{64}$' AND char_length(approval_issued_at) BETWEEN 20 AND 40
        AND approval_signature ~ '^[A-Za-z0-9_-]{86}$' AND approval_at IS NOT NULL)) NOT VALID,
  ADD CONSTRAINT local_command_requests_approved_via
    CHECK (approved_via IS NULL OR (target_kind = 'machine' AND approved_via IN ('terminal','app','always'))) NOT VALID;

-- The approver keys each paired machine pinned, one row per key, written when a pairing completes. Revocations are
-- listed per machine from these rows, so another key the person revoked never crowds out one this machine still
-- holds. No reference to cloud_v2_approver_keys: a pin whose key row is gone (its app install was deleted) stays here
-- and reads as revoked. Pairing rows are erased a day after they end, so they cannot serve.
CREATE TABLE cloud_v2_machine_approver_pins (
  user_id uuid NOT NULL,
  machine_id uuid NOT NULL,
  key_id text NOT NULL CHECK (key_id ~ '^[0-9a-f]{64}$'),
  pinned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, machine_id, key_id),
  FOREIGN KEY (user_id, machine_id) REFERENCES cloud_v2_device_machines(user_id, id) ON DELETE CASCADE
);
ALTER TABLE cloud_v2_machine_approver_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_machine_approver_pins FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_machine_approver_pins USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_v2_machine_approver_pins TO zeros_app;
-- Pairings confirmed in the last day (Dev previews only, behind CLOUD_V2_DEVICE_PAIRING). Older pins are not
-- recoverable; such a machine learns nothing until it pairs again, which is no worse than before this table.
INSERT INTO cloud_v2_machine_approver_pins(user_id,machine_id,key_id,pinned_at)
  SELECT user_id,machine_ref,approver_key_id,ended_at FROM cloud_v2_device_pairings WHERE state='confirmed' AND machine_ref IS NOT NULL
  ON CONFLICT DO NOTHING;
