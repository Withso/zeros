-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Computers people control from another device (REMOTE_MACHINES_ENABLED). Who may use each one, and nothing of what is on
-- it: no repository, workspace, chat, file or path is ever named here. A host asks for its signed directory, which is
-- made from these rows for each request and never stored.
CREATE TABLE remote_machines (
  id uuid PRIMARY KEY,
  -- A personal machine is its owner's alone; an organization's is run by its administrators.
  org_id uuid REFERENCES organizations(id) ON DELETE CASCADE,
  owner_user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  host_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  host_key text NOT NULL CHECK (host_key ~ '^[A-Za-z0-9_-]{43}$'),
  -- Removed with the machine; the rest of a released machine goes 30 days later.
  name text CHECK (char_length(name) BETWEEN 1 AND 100),
  trusted_people boolean NOT NULL DEFAULT false,
  offline_history text NOT NULL CHECK (offline_history IN ('allowed','prohibited')),
  max_age_ms bigint CHECK (max_age_ms BETWEEN 900000 AND 604800000),
  -- What the last directory said, as a digest, and its number. A different digest takes a higher number, so one number
  -- never stands for two directories. Numbers follow the clock, so a restored backup never repeats one either.
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  facts_sha256 bytea CHECK (octet_length(facts_sha256) = 32),
  enrolled_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_answered_at timestamptz,
  released_at timestamptz,
  CHECK ((org_id IS NULL) <> (owner_user_id IS NULL)),
  CHECK ((org_id IS NULL) = (max_age_ms IS NULL)),
  CHECK (org_id IS NOT NULL OR NOT trusted_people),
  CHECK ((released_at IS NULL) = (name IS NOT NULL)),
  UNIQUE (id, org_id)
);
CREATE UNIQUE INDEX remote_machines_host ON remote_machines (host_id, profile_id) WHERE released_at IS NULL;
CREATE INDEX remote_machines_org ON remote_machines (org_id) WHERE org_id IS NOT NULL;
CREATE INDEX remote_machines_owner ON remote_machines (owner_user_id) WHERE owner_user_id IS NOT NULL;
CREATE INDEX remote_machines_released ON remote_machines (released_at) WHERE released_at IS NOT NULL;

-- An organization machine's people. Leaving the organization removes the row, so coming back never brings access back.
-- A personal machine has one row, its owner's, for that person's devices to belong to.
CREATE TABLE remote_machine_people (
  machine_id uuid NOT NULL REFERENCES remote_machines(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id uuid,
  trusted boolean NOT NULL DEFAULT false,
  full_terminal boolean NOT NULL DEFAULT false,
  added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (machine_id, user_id),
  CHECK (trusted OR NOT full_terminal),
  CHECK (org_id IS NOT NULL OR NOT trusted),
  FOREIGN KEY (machine_id, org_id) REFERENCES remote_machines(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX remote_machine_people_member ON remote_machine_people (org_id, user_id);
CREATE INDEX remote_machine_people_user ON remote_machine_people (user_id);

CREATE TABLE remote_machine_projects (
  machine_id uuid NOT NULL,
  user_id uuid NOT NULL,
  project_id uuid NOT NULL REFERENCES cloud_projects(id) ON DELETE CASCADE,
  -- Follows the clock, so access lost and given back is never the same access.
  revision bigint NOT NULL CHECK (revision > 0),
  capabilities text[] NOT NULL CHECK (cardinality(capabilities) BETWEEN 1 AND 7
    AND capabilities <@ ARRAY['read','edit','create-workspace','commit-local','push-publish','run-agent','terminal']
    AND (NOT 'run-agent' = ANY(capabilities) OR 'read' = ANY(capabilities))),
  other_workspaces boolean NOT NULL,
  workspace_limit integer CHECK (workspace_limit BETWEEN 0 AND 1000),
  PRIMARY KEY (machine_id, user_id, project_id),
  FOREIGN KEY (machine_id, user_id) REFERENCES remote_machine_people(machine_id, user_id) ON DELETE CASCADE
);
CREATE INDEX remote_machine_projects_project ON remote_machine_projects (project_id);

-- One key for one pairing. Its holder proved it, signed in as this person.
CREATE TABLE remote_machine_devices (
  machine_id uuid NOT NULL,
  user_id uuid NOT NULL,
  device_key text NOT NULL CHECK (device_key ~ '^[A-Za-z0-9_-]{43}$'),
  added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (machine_id, device_key),
  FOREIGN KEY (machine_id, user_id) REFERENCES remote_machine_people(machine_id, user_id) ON DELETE CASCADE
);
CREATE INDEX remote_machine_devices_person ON remote_machine_devices (machine_id, user_id);

-- Keys that were removed here, without whose they were. A pairing's key is used once: whoever still holds one, such as a
-- stolen device that is still signed in, can't prove it again. The host's owner lets a new pairing in instead.
CREATE TABLE remote_machine_removed_devices (
  machine_id uuid NOT NULL REFERENCES remote_machines(id) ON DELETE CASCADE,
  device_key text NOT NULL CHECK (device_key ~ '^[A-Za-z0-9_-]{43}$'),
  removed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (machine_id, device_key)
);
-- However the row went: by itself, with its person, or because they left the organization.
CREATE FUNCTION keep_removed_remote_device() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO public.remote_machine_removed_devices(machine_id, device_key)
    SELECT OLD.machine_id, OLD.device_key WHERE EXISTS (SELECT 1 FROM public.remote_machines WHERE id = OLD.machine_id)
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;
CREATE TRIGGER remote_machine_device_removed AFTER DELETE ON remote_machine_devices
  FOR EACH ROW EXECUTE FUNCTION keep_removed_remote_device();

-- Wakes a host that is waiting for its next directory, also when a row went because someone left the organization.
CREATE FUNCTION notify_remote_machine() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_notify('zeros_remote_machine', CASE WHEN TG_TABLE_NAME = 'remote_machines'
    THEN to_jsonb(coalesce(NEW, OLD))->>'id' ELSE to_jsonb(coalesce(NEW, OLD))->>'machine_id' END);
  RETURN NULL;
END;
$$;
CREATE TRIGGER remote_machine_changed AFTER DELETE OR UPDATE OF name, trusted_people, offline_history, max_age_ms, released_at ON remote_machines
  FOR EACH ROW EXECUTE FUNCTION notify_remote_machine();
CREATE TRIGGER remote_machine_person_changed AFTER INSERT OR UPDATE OR DELETE ON remote_machine_people
  FOR EACH ROW EXECUTE FUNCTION notify_remote_machine();
CREATE TRIGGER remote_machine_project_changed AFTER INSERT OR UPDATE OR DELETE ON remote_machine_projects
  FOR EACH ROW EXECUTE FUNCTION notify_remote_machine();
CREATE TRIGGER remote_machine_device_changed AFTER INSERT OR DELETE ON remote_machine_devices
  FOR EACH ROW EXECUTE FUNCTION notify_remote_machine();

ALTER TABLE remote_machines ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_machines FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_machines USING (app_is_system()) WITH CHECK (app_is_system());
ALTER TABLE remote_machine_people ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_machine_people FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_machine_people USING (app_is_system()) WITH CHECK (app_is_system());
ALTER TABLE remote_machine_projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_machine_projects FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_machine_projects USING (app_is_system()) WITH CHECK (app_is_system());
ALTER TABLE remote_machine_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_machine_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_machine_devices USING (app_is_system()) WITH CHECK (app_is_system());
ALTER TABLE remote_machine_removed_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE remote_machine_removed_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON remote_machine_removed_devices USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON remote_machines, remote_machine_people, remote_machine_projects, remote_machine_devices,
  remote_machine_removed_devices TO zeros_app;
