-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- The existing personal room is also used to release a computer. Keep accounting independent.
CREATE TABLE remote_usage_rooms (
  machine_id uuid PRIMARY KEY REFERENCES remote_machines(id) ON DELETE CASCADE,
  registered_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  room_id text CHECK (room_id ~ '^[A-Za-z0-9_-]{22}$'),
  slot text CHECK (slot ~ '^[A-Za-z0-9_-]{22}$'),
  selected_org_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
  seen_at timestamptz,
  claim uuid,
  next_at timestamptz NOT NULL DEFAULT '-infinity',
  CHECK ((room_id IS NULL) = (slot IS NULL))
);
CREATE INDEX remote_usage_due ON remote_usage_rooms(next_at, machine_id);

-- Remember each independent counter, even if an earlier answer arrives after a replacement.
CREATE TABLE remote_usage_counters (
  counter_id text PRIMARY KEY CHECK (counter_id ~ '^[A-Za-z0-9_-]{22}$'),
  machine_id uuid NOT NULL REFERENCES remote_machines(id) ON DELETE CASCADE,
  messages bigint NOT NULL CHECK (messages >= 0),
  bytes bigint NOT NULL CHECK (bytes >= 0)
);
CREATE INDEX remote_usage_counters_machine ON remote_usage_counters(machine_id);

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
