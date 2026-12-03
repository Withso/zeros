-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Session status is checked when registrations are read. A status change on
-- auth_sessions needs no push trigger, lookup or lock.
CREATE TABLE ios_push_installations (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  installation_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider = 'workos'),
  provider_session_id text NOT NULL CHECK (char_length(provider_session_id) BETWEEN 1 AND 512),
  bundle_id text NOT NULL CHECK (bundle_id IN ('build.zeros.ios.alpha', 'build.zeros.ios')),
  apns_environment text NOT NULL CHECK (apns_environment IN ('sandbox', 'production')),
  app_version text NOT NULL CHECK (char_length(app_version) BETWEEN 1 AND 128),
  device_box jsonb NOT NULL CHECK (jsonb_typeof(device_box) = 'object'),
  device_mac bytea NOT NULL CHECK (octet_length(device_mac) = 32),
  -- One scoped destination HMAC per retained credential key, current version first.
  destination_tags bytea[] NOT NULL CHECK (cardinality(destination_tags) > 0 AND
    array_position(destination_tags, NULL) IS NULL AND octet_length(destination_tags[1]) = 32),
  push_to_start_box jsonb CHECK (jsonb_typeof(push_to_start_box) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (user_id, installation_id)
);

CREATE INDEX ios_push_installations_destinations ON ios_push_installations USING gin(destination_tags);
CREATE UNIQUE INDEX ios_push_installations_current_destination ON ios_push_installations ((destination_tags[1]));

CREATE TABLE ios_push_activities (
  user_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  activity_id text NOT NULL CHECK (char_length(activity_id) BETWEEN 1 AND 128),
  apns_environment text NOT NULL CHECK (apns_environment IN ('sandbox', 'production')),
  token_box jsonb NOT NULL CHECK (jsonb_typeof(token_box) = 'object'),
  token_mac bytea NOT NULL CHECK (octet_length(token_mac) = 32),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (user_id, installation_id, activity_id),
  FOREIGN KEY (user_id, installation_id) REFERENCES ios_push_installations ON DELETE CASCADE
);

ALTER TABLE ios_push_installations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ios_push_installations FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON ios_push_installations USING (app_is_system()) WITH CHECK (app_is_system());
ALTER TABLE ios_push_activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE ios_push_activities FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON ios_push_activities USING (app_is_system()) WITH CHECK (app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON ios_push_installations, ios_push_activities TO zeros_app;
