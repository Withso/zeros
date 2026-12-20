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
