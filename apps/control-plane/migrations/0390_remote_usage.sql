-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- The existing personal room is also used to release a computer. Keep accounting independent.
CREATE TABLE remote_usage_rooms (
  machine_id uuid PRIMARY KEY REFERENCES remote_machines(id) ON DELETE CASCADE,
  registered_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reported boolean NOT NULL DEFAULT false,
  pending_by uuid REFERENCES users(id) ON DELETE SET NULL,
  pending_room_id text CHECK (pending_room_id ~ '^[A-Za-z0-9_-]{22}$'),
  pending_slot text CHECK (pending_slot ~ '^[A-Za-z0-9_-]{22}$'),
  delay_minutes smallint NOT NULL DEFAULT 0 CHECK (delay_minutes BETWEEN 0 AND 60),
  room_id text CHECK (room_id ~ '^[A-Za-z0-9_-]{22}$'),
  slot text CHECK (slot ~ '^[A-Za-z0-9_-]{22}$'),
  selected_org_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
  seen_at timestamptz,
  claim uuid,
  next_at timestamptz NOT NULL DEFAULT '-infinity',
  CHECK ((room_id IS NULL) = (slot IS NULL)),
  CHECK ((pending_room_id IS NULL) = (pending_slot IS NULL))
);
CREATE INDEX remote_usage_due ON remote_usage_rooms(next_at, machine_id);

-- The Relay generates a random counter for each room lifetime. Keep its high water mark
-- across re-enrollment and deletion of the old machine, without a link to an account.
CREATE TABLE remote_usage_counters (
  counter_id text PRIMARY KEY CHECK (counter_id ~ '^[A-Za-z0-9_-]{22}$'),
  messages bigint NOT NULL CHECK (messages >= 0),
  bytes bigint NOT NULL CHECK (bytes >= 0)
);

-- Personal totals and transferred bytes. Organization message totals here mirror
-- remote traffic only. organizationUsage is authoritative for organization messages.
CREATE TABLE remote_usage_months (
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL CHECK (period_end > period_start),
  messages bigint NOT NULL CHECK (messages >= 0),
  bytes bigint NOT NULL CHECK (bytes >= 0),
  CHECK ((org_id IS NULL) <> (user_id IS NULL)),
  UNIQUE NULLS NOT DISTINCT (org_id, user_id, period_start)
);

CREATE INDEX remote_usage_months_user ON remote_usage_months(user_id) WHERE user_id IS NOT NULL;
CREATE INDEX remote_usage_registered_by ON remote_usage_rooms(registered_by);
CREATE INDEX remote_usage_pending_by ON remote_usage_rooms(pending_by) WHERE pending_by IS NOT NULL;

ALTER TABLE remote_usage_rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_usage_rooms FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_usage_rooms USING (app_is_system()) WITH CHECK (app_is_system());
ALTER TABLE remote_usage_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_usage_counters FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_usage_counters USING (app_is_system()) WITH CHECK (app_is_system());
ALTER TABLE remote_usage_months ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_usage_months FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_usage_months USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON remote_usage_rooms, remote_usage_counters, remote_usage_months TO zeros_app;
