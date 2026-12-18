-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

CREATE TABLE cloud_v2_bots (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id text NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 128),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40 AND btrim(name) <> ''),
  instructions text CHECK (char_length(instructions) <= 32768),
  avatar jsonb NOT NULL CHECK (jsonb_typeof(avatar)='object' AND avatar @> '{"version":1}' AND octet_length(avatar::text)<=1024),
  -- Removing a project must neither erase its owner's Bot nor silently rebind it by name.
  project_id uuid NOT NULL,
  repositories jsonb NOT NULL CHECK (jsonb_typeof(repositories)='array' AND jsonb_array_length(repositories) BETWEEN 1 AND 10),
  agent text NOT NULL CHECK (agent IN ('claude','codex','cursor')),
  model text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 256),
  effort text CHECK (char_length(effort) BETWEEN 1 AND 64),
  fast boolean NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id,owner_user_id,request_id)
);
CREATE INDEX cloud_v2_bots_owner ON cloud_v2_bots (owner_user_id,org_id,created_at DESC,id);
ALTER TABLE cloud_v2_bots ENABLE ROW LEVEL SECURITY;
ALTER TABLE cloud_v2_bots FORCE ROW LEVEL SECURITY;
CREATE POLICY system_only ON cloud_v2_bots USING (app_is_system()) WITH CHECK (app_is_system());
CREATE POLICY cloud_v2_bots_owner ON cloud_v2_bots AS RESTRICTIVE USING (
  owner_user_id=app_current_user()
  AND org_id=nullif(current_setting('app.bot_org_id',true),'')::uuid
  AND EXISTS (
    SELECT 1 FROM organization_members m
    JOIN users u ON u.id=m.user_id AND u.auth_status='active' AND u.deleted_at IS NULL
    JOIN organizations o ON o.id=m.org_id AND o.deleted_at IS NULL AND o.lifecycle_status='active'
      AND NOT o.is_personal AND cloud_organization_enabled(o)
    WHERE m.org_id=cloud_v2_bots.org_id AND m.user_id=cloud_v2_bots.owner_user_id
  )
);
CREATE POLICY cloud_v2_bots_no_delete ON cloud_v2_bots AS RESTRICTIVE FOR DELETE USING (false);

-- 0004 also grants table-wide UPDATE by default. A profile edit must never
-- change the approved execution scope, owner, or original creation receipt.
CREATE FUNCTION cloud_v2_bot_identity_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Bot identity is immutable' USING ERRCODE = '42501';
END;
$$;
CREATE TRIGGER cloud_v2_bot_identity_immutable
  BEFORE UPDATE OF id,org_id,owner_user_id,request_id,request_hash,project_id,repositories,agent,model,effort,fast,created_at
  ON cloud_v2_bots FOR EACH ROW EXECUTE FUNCTION cloud_v2_bot_identity_immutable();

GRANT SELECT, INSERT, UPDATE (name, instructions, avatar, revision, updated_at) ON cloud_v2_bots TO zeros_app;
