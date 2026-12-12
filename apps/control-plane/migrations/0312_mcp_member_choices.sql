-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Choices about organization MCP servers that live beside the server, never in
-- organization_extensions: writing that table reloads computers and ends cloud
-- turns, and these choices must do neither. New tables only; nothing existing
-- is rewritten.

-- D5: a member turns an organization-shared server off for themselves. A row
-- means Off for that member only; no row is the default, On. Leaving the
-- organization removes the choice with the membership.
CREATE TABLE organization_mcp_member_off (
  extension_id uuid NOT NULL REFERENCES organization_extensions(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (extension_id, user_id),
  FOREIGN KEY (org_id, user_id) REFERENCES organization_members(org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX organization_mcp_member_off_member ON organization_mcp_member_off (org_id, user_id);

-- D45 Used in: a server is used in every repository unless a row excludes one.
-- The server's owner scope decides (an organization admin for a shared server,
-- its owner for a personal one), so a row applies to everyone the server
-- reaches. `repository` is the lowercase name; `repository_id` is GitHub's
-- immutable ID when the repository was admitted with one. A row with an ID is
-- that repository's under any later name, so a renamed repository stays
-- excluded; a different repository that later takes the name keeps its own
-- row beside it. A row without an ID is its name's.
CREATE TABLE organization_mcp_repository_exclusions (
  extension_id uuid NOT NULL REFERENCES organization_extensions(id) ON DELETE CASCADE,
  repository text NOT NULL CHECK (repository = lower(repository) AND length(repository) BETWEEN 3 AND 255),
  repository_id bigint CHECK (repository_id > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX organization_mcp_repository_exclusions_id ON organization_mcp_repository_exclusions (extension_id, repository_id)
  WHERE repository_id IS NOT NULL;
CREATE UNIQUE INDEX organization_mcp_repository_exclusions_name ON organization_mcp_repository_exclusions (extension_id, repository)
  WHERE repository_id IS NULL;
CREATE INDEX organization_mcp_repository_exclusions_repository ON organization_mcp_repository_exclusions (extension_id, repository);

-- D21/D22 Use for repositories: which of a member's accounts on a server signs
-- in for a repository. No row means the member's Default account. The account
-- must be the same member's on the same server; removing the account, the
-- server or the membership removes the choice. Rows are keyed as exclusions
-- are: by GitHub ID when known, otherwise by name.
CREATE TABLE organization_mcp_account_repositories (
  extension_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  repository text NOT NULL CHECK (repository = lower(repository) AND length(repository) BETWEEN 3 AND 255),
  repository_id bigint CHECK (repository_id > 0),
  account_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (account_id, extension_id, owner_user_id)
    REFERENCES organization_mcp_accounts(id, extension_id, owner_user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX organization_mcp_account_repositories_id ON organization_mcp_account_repositories (extension_id, owner_user_id, repository_id)
  WHERE repository_id IS NOT NULL;
CREATE UNIQUE INDEX organization_mcp_account_repositories_name ON organization_mcp_account_repositories (extension_id, owner_user_id, repository)
  WHERE repository_id IS NULL;
CREATE INDEX organization_mcp_account_repositories_repository ON organization_mcp_account_repositories (extension_id, owner_user_id, repository);
CREATE INDEX organization_mcp_account_repositories_account ON organization_mcp_account_repositories (account_id);

ALTER TABLE organization_mcp_member_off ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_member_off FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_member_off_system ON organization_mcp_member_off FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
ALTER TABLE organization_mcp_repository_exclusions ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_repository_exclusions FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_repository_exclusions_system ON organization_mcp_repository_exclusions FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
ALTER TABLE organization_mcp_account_repositories ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_mcp_account_repositories FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_mcp_account_repositories_system ON organization_mcp_account_repositories FOR ALL USING(app_is_system()) WITH CHECK(app_is_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON organization_mcp_member_off, organization_mcp_repository_exclusions, organization_mcp_account_repositories TO zeros_app;
