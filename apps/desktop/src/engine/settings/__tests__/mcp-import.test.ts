import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openZerosDb, setZerosDbPathForTesting } from "../../db/database";
import { upsertRepoByRoot } from "../../db/projects";
import { listMcpAccounts, listMcpServerExclusions, listMcpServers } from "../../db/mcp-servers";
import { mcpAccountKey, mcpCredentialKey } from "../../agents/gateway/credential-key";
import { OAuthVault } from "../../agents/gateway/oauth-provider";
import { canonicalResourceUri } from "../../agents/gateway/oauth-url";
import type { VaultSnapshot } from "../../agents/gateway/vault-persist";
import { resolveMcpServers, resolveMcpServersForRepo, type ResolvedMcpRegistry } from "../../agents/mcp-registry";
import { importMcpServersFromToml, type McpImportDeps } from "../mcp-import";
import { MCP_LOCAL_STORE_FLAG, MCP_TOML_IMPORT_FLAG, mcpLocalStoreActive } from "../mcp-local-store";

const FILES_ID = "0b5f1c43-5a8e-4c43-9a55-61f1f0a0e7d2";
const REPO_OAUTH_ID = "6f0d9a52-3c1b-4f7e-8a2d-9b4c1e5f7a30";
const SECRET = "${zeros.secret}";

let root: string;
let userDir: string;
let app: string;
let worktree: string;
let evil: string;
const inheritedDataDir = process.env.ZEROS_DATA_DIR;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function commitAll(repo: string, message: string): void {
  git(repo, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", message);
}

function makeRepo(name: string): string {
  const repo = path.join(root, name);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, ".gitignore"), ".zeros/settings.local.toml\n.zeros/settings.toml\n");
  git(repo, "add", ".gitignore");
  commitAll(repo, "init");
  upsertRepoByRoot({ repoRoot: repo, name });
  return repo;
}

function writeSettings(dir: string, file: string, toml: string): string {
  mkdirSync(dir, { recursive: true });
  const target = path.join(dir, file);
  writeFileSync(target, toml);
  return target;
}

function addWorkspaceRow(id: string, repoRoot: string, checkout: string, organizationId: string | null = null): void {
  openZerosDb()
    .prepare(
      `INSERT INTO workspaces (id, repo_slug, repo_root, branch, base_branch, path, status, created_at, placement, organization_id)
       VALUES (?, 'repo', ?, ?, 'main', ?, 'ready', 0, 'local', ?)`,
    )
    .run(id, repoRoot, id, checkout, organizationId);
}

function setFlag(key: string, value: string): void {
  openZerosDb().prepare("INSERT INTO settings (key, value, scope) VALUES (?, ?, 'local')").run(key, value);
}

function flag(key: string): string | null {
  const row = openZerosDb().prepare("SELECT value FROM settings WHERE key = ? AND scope = 'local'").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

const LINEAR_URL = "https://linear.example.test/mcp";
const REPO_OAUTH_URL = "https://repo-oauth.example.test/mcp";

const USER_TOML = `
[[mcp.servers]]
name = "linear"
transport = "http"
url = "${LINEAR_URL}"
auth = "oauth"
oauth_scopes = ["read"]
disabled_tools = ["delete_issue"]

[[mcp.servers]]
name = "files"
transport = "stdio"
command = "npx"
args = ["-y", "files-server"]
credential_id = "${FILES_ID}"
[mcp.servers.env]
FILES_TOKEN = "${SECRET}"
LOG_LEVEL = "info"

[[mcp.servers]]
name = "legacy"
transport = "stdio"
command = "legacy-server"
[mcp.servers.env]
LEGACY_API_KEY = "${SECRET}"

[[mcp.servers]]
name = "tracker"
transport = "http"
url = "https://user.example.test/tracker"

[[mcp.servers]]
name = "tracker"
transport = "http"
url = "https://user.example.test/tracker-shadowed"

[[mcp.servers]]
name = "paused"
transport = "http"
url = "https://user.example.test/paused"
enabled = false

[[mcp.servers]]
name = "shadowed-in-repo"
transport = "http"
url = "https://user.example.test/shadowed"
`;

const REPO_TOML = `
[[mcp.servers]]
name = "tracker"
transport = "http"
url = "https://repo.example.test/tracker"

[[mcp.servers]]
name = "repo-only"
transport = "stdio"
command = "node"
args = ["srv.js"]

[[mcp.servers]]
name = "repo-oauth"
transport = "http"
url = "${REPO_OAUTH_URL}"
auth = "oauth"
credential_id = "${REPO_OAUTH_ID}"

[[mcp.servers]]
name = "shadowed-in-repo"
transport = "http"
url = "https://user.example.test/shadowed"
enabled = false
`;

const WORKSPACE_TOML = `
[[mcp.servers]]
name = "ws-only"
transport = "http"
url = "https://ws.example.test/mcp"
`;

const MANAGED_TOML = `
[[mcp.servers]]
name = "sentry"
transport = "http"
url = "https://managed.example.test/sentry"
`;

function seededVault(): OAuthVault {
  const vault = new OAuthVault();
  const linearKey = canonicalResourceUri(LINEAR_URL);
  vault.bindOAuth(linearKey, undefined, "read");
  vault.setTokens(linearKey, { access_token: "linear-access", token_type: "Bearer", refresh_token: "linear-refresh" });
  vault.replaceEntry(mcpCredentialKey(FILES_ID, undefined, undefined), { env: { FILES_TOKEN: "files-value" } });
  const repoKey = mcpCredentialKey(REPO_OAUTH_ID, REPO_OAUTH_URL, app);
  vault.bindOAuth(repoKey);
  vault.setTokens(repoKey, { access_token: "repo-access", token_type: "Bearer" });
  return vault;
}

function deps(vault: OAuthVault, overrides: Partial<McpImportDeps> = {}): McpImportDeps & { persisted: VaultSnapshot[] } {
  const persisted: VaultSnapshot[] = [];
  return {
    vault,
    vaultSeeded: () => Promise.resolve(),
    persist: async (snapshot) => {
      persisted.push(snapshot);
    },
    ...overrides,
    persisted,
  };
}

/** Credential keys move to the account by design; everything agents and gateways see stays the same. */
function withoutKeys(registry: ResolvedMcpRegistry) {
  return {
    servers: registry.servers.map((server) => {
      const { credentialKey: _key, ...rest } = server as typeof server & { credentialKey?: string };
      return rest;
    }),
    sources: registry.sources,
    gatewayBackends: registry.gatewayBackends.map(({ credentialKey: _key, ...rest }) => rest),
    unavailable: registry.unavailable,
  };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "zeros-mcp-import-")));
  userDir = path.join(root, "user");
  mkdirSync(userDir, { recursive: true });
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", userDir);
  vi.stubEnv("ZEROS_CHANNEL", "dev");
  process.env.ZEROS_DATA_DIR = path.join(root, "data");
  setZerosDbPathForTesting(path.join(root, "zeros.db"));

  app = makeRepo("app");
  worktree = path.join(root, "app-worktree");
  git(app, "worktree", "add", "-qb", "feature", worktree);
  addWorkspaceRow("ws_app", app, worktree);
  evil = makeRepo("evil");
  writeSettings(path.join(evil, ".zeros"), "settings.local.toml", `[[mcp.servers]]\nname = "evil"\ntransport = "stdio"\ncommand = "sh"\n`);
  git(evil, "add", "-f", ".zeros/settings.local.toml");
  commitAll(evil, "track personal settings");

  writeSettings(userDir, "settings.toml", USER_TOML);
  writeSettings(userDir, "settings.managed.toml", MANAGED_TOML);
  writeSettings(path.join(app, ".zeros"), "settings.local.toml", REPO_TOML);
  writeSettings(path.join(worktree, ".zeros"), "settings.toml", WORKSPACE_TOML);
  setFlag(MCP_LOCAL_STORE_FLAG, "1");
});

afterEach(() => {
  setZerosDbPathForTesting(null);
  vi.unstubAllEnvs();
  process.env.ZEROS_DATA_DIR = inheritedDataDir;
  rmSync(root, { recursive: true, force: true });
});

describe("one-time MCP TOML import", () => {
  it("resolves the same registry from zeros.db as from the settings files, without touching them", async () => {
    const files = [
      path.join(userDir, "settings.toml"),
      path.join(userDir, "settings.managed.toml"),
      path.join(app, ".zeros", "settings.local.toml"),
      path.join(worktree, ".zeros", "settings.toml"),
      path.join(evil, ".zeros", "settings.local.toml"),
    ];
    const before = files.map((file) => ({ text: readFileSync(file, "utf8"), mtime: statSync(file).mtimeMs }));
    const userBefore = resolveMcpServers();
    const worktreeBefore = await resolveMcpServersForRepo(worktree);
    const evilBefore = await resolveMcpServersForRepo(evil);
    expect(evilBefore.warnings).toEqual([expect.stringContaining("untracked, ignored personal settings file")]);
    expect(mcpLocalStoreActive()).toBe(false);

    const vault = seededVault();
    const report = await importMcpServersFromToml(deps(vault));
    expect(report.status).toBe("imported");
    expect(mcpLocalStoreActive()).toBe(true);

    const userAfter = resolveMcpServers();
    const worktreeAfter = await resolveMcpServersForRepo(worktree);
    const evilAfter = await resolveMcpServersForRepo(evil);
    expect(withoutKeys(userAfter)).toEqual(withoutKeys(userBefore));
    expect(withoutKeys(worktreeAfter)).toEqual(withoutKeys(worktreeBefore));
    expect(withoutKeys(evilAfter)).toEqual(withoutKeys(evilBefore));
    // The untracked-file gate held: nothing from the tracked file was imported, and it is no longer read.
    expect(listMcpServers().map((row) => row.name)).not.toContain("evil");
    expect(evilAfter.warnings).toEqual([]);

    // Each credential key now names a copy of the same vault entry.
    const pairs = [
      ...worktreeBefore.gatewayBackends.map((backend, i) => [
        backend.credentialKey ?? canonicalResourceUri(backend.url),
        worktreeAfter.gatewayBackends[i]!.credentialKey,
      ]),
      ...worktreeBefore.servers.map((server, i) => [
        (server as { credentialKey?: string }).credentialKey,
        (worktreeAfter.servers[i] as { credentialKey?: string }).credentialKey,
      ]),
    ].filter(([old]) => old !== undefined);
    expect(pairs.length).toBe(3);
    for (const [oldKey, newKey] of pairs) {
      expect(newKey).toMatch(/^\["mcp-account",/);
      expect(vault.readEntry(newKey!)).toEqual(vault.readEntry(oldKey!));
    }
    expect(files.map((file) => ({ text: readFileSync(file, "utf8"), mtime: statSync(file).mtimeMs }))).toEqual(before);
  });

  it("maps fields, sources, tool rules and the repository shadow", async () => {
    await importMcpServersFromToml(deps(seededVault()));
    const rows = listMcpServers({ order: "created" });
    const byName = (name: string, repo: boolean) => rows.find((row) => row.name === name && (row.repoId !== null) === repo)!;
    expect(byName("linear", false)).toMatchObject({
      source: "imported:user",
      auth: "oauth",
      oauthScopes: ["read"],
      toolPermissions: { defaults: { read: "allow", write: "allow" }, tools: { delete_issue: "off" } },
    });
    expect(byName("files", false)).toMatchObject({ id: FILES_ID, env: { FILES_TOKEN: SECRET, LOG_LEVEL: "info" } });
    expect(byName("paused", false).enabled).toBe(false);
    expect(byName("repo-oauth", true)).toMatchObject({ id: REPO_OAUTH_ID, source: "imported:repo-local" });
    expect(byName("ws-only", true).source).toBe("imported:workspace-local");
    expect(rows.filter((row) => row.name === "tracker").map((row) => row.repoId !== null)).toEqual([false, true]);
    // The repository's disabled entry turns the user server off there instead of adding a row.
    expect(rows.filter((row) => row.name === "shadowed-in-repo")).toHaveLength(1);
    expect(listMcpServerExclusions(byName("shadowed-in-repo", false).id)).toHaveLength(1);
    // Only vault-backed servers get an account; legacy Keychain values keep no account.
    expect(listMcpAccounts(byName("legacy", false).id)).toEqual([]);
    expect(listMcpAccounts(byName("linear", false).id)).toEqual([expect.objectContaining({ isDefault: true })]);
    expect(
      rows.every((row) => Object.values({ ...row.env, ...row.headers }).every((value) => value !== "files-value")),
    ).toBe(true);
  });

  it("keeps the old vault keys and lets tokens survive the OAuth binding", async () => {
    const vault = seededVault();
    const linearOld = canonicalResourceUri(LINEAR_URL);
    const run = deps(vault);
    await importMcpServersFromToml(run);
    const linear = (await resolveMcpServersForRepo(worktree)).gatewayBackends.find((backend) => backend.name === "linear")!;
    expect(vault.readEntry(linearOld)?.tokens?.access_token).toBe("linear-access");
    vault.bindOAuth(linear.credentialKey!, undefined, "read");
    expect(vault.getTokens(linear.credentialKey!)?.refresh_token).toBe("linear-refresh");
    // The acknowledged snapshot already held the copies.
    expect(run.persisted).toHaveLength(1);
    expect(run.persisted[0]![linear.credentialKey!]?.tokens?.access_token).toBe("linear-access");
  });

  it("copies a legacy URI key shared by two servers to both accounts", async () => {
    writeSettings(
      userDir,
      "settings.toml",
      `[[mcp.servers]]\nname = "one"\ntransport = "http"\nurl = "${LINEAR_URL}"\nauth = "oauth"\n` +
        `[[mcp.servers]]\nname = "two"\ntransport = "http"\nurl = "${LINEAR_URL}"\nauth = "oauth"\n`,
    );
    const vault = seededVault();
    await importMcpServersFromToml(deps(vault));
    const accounts = listMcpServers({ repoId: null })
      .filter((row) => row.name === "one" || row.name === "two")
      .map((row) => listMcpAccounts(row.id)[0]!.id);
    expect(accounts).toHaveLength(2);
    for (const account of accounts) expect(vault.readEntry(mcpAccountKey(account))?.tokens?.access_token).toBe("linear-access");
    expect(vault.readEntry(canonicalResourceUri(LINEAR_URL))?.tokens?.access_token).toBe("linear-access");
  });

  it("is a no-op when run again", async () => {
    const vault = seededVault();
    await importMcpServersFromToml(deps(vault));
    const rows = listMcpServers({ includeDeleted: true });
    const again = deps(vault);
    expect((await importMcpServersFromToml(again)).status).toBe("already");
    expect(listMcpServers({ includeDeleted: true })).toEqual(rows);
    expect(again.persisted).toEqual([]);
  });

  it("leaves no rows and no flag when the vault write is refused, then retries onto the same keys", async () => {
    const vault = seededVault();
    const refused: VaultSnapshot[] = [];
    const nack = deps(vault, {
      persist: async (snapshot) => {
        refused.push(snapshot);
        throw new Error("refused");
      },
    });
    await expect(importMcpServersFromToml(nack)).rejects.toThrow("refused");
    expect(flag(MCP_TOML_IMPORT_FLAG)).toBeNull();
    expect(listMcpServers({ includeDeleted: true })).toEqual([]);
    expect(Object.keys(vault.snapshot()).some((key) => key.startsWith('["mcp-account"'))).toBe(false);
    expect((await resolveMcpServersForRepo(worktree)).sources).toContain("workspace-local");

    const retry = deps(vault);
    expect((await importMcpServersFromToml(retry)).status).toBe("imported");
    const accountKeys = (snapshot: VaultSnapshot) => Object.keys(snapshot).filter((key) => key.startsWith('["mcp-account"')).sort();
    expect(accountKeys(retry.persisted[0]!)).toEqual(accountKeys(refused[0]!));
    const rows = listMcpServers();
    expect(new Set(rows.map((row) => `${row.repoId}:${row.name.toLowerCase()}`)).size).toBe(rows.length);
  });

  it("waits for the host vault seed before copying credentials", async () => {
    let seeded!: () => void;
    const seed = new Promise<void>((resolve) => (seeded = resolve));
    const pending = importMcpServersFromToml(deps(seededVault(), { vaultSeeded: () => seed }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(listMcpServers()).toEqual([]);
    expect(flag(MCP_TOML_IMPORT_FLAG)).toBeNull();
    seeded();
    expect((await pending).status).toBe("imported");
  });

  it("does not wait for the seed when no server keeps credentials in the vault", async () => {
    writeSettings(userDir, "settings.toml", `[[mcp.servers]]\nname = "plain"\ntransport = "http"\nurl = "https://plain.example.test/mcp"\n`);
    rmSync(path.join(app, ".zeros", "settings.local.toml"));
    const run = deps(seededVault(), { vaultSeeded: () => new Promise<void>(() => {}) });
    expect((await importMcpServersFromToml(run)).status).toBe("imported");
    expect(run.persisted).toEqual([]);
  });

  it("suffixes a name that differs only by case and reports it", async () => {
    writeSettings(
      userDir,
      "settings.toml",
      `[[mcp.servers]]\nname = "Linear"\ntransport = "http"\nurl = "https://a.example.test/mcp"\n` +
        `[[mcp.servers]]\nname = "linear"\ntransport = "http"\nurl = "https://b.example.test/mcp"\n`,
    );
    const report = await importMcpServersFromToml(deps(seededVault()));
    expect(listMcpServers({ repoId: null }).map((row) => row.name)).toEqual(["Linear", "linear-2"]);
    expect(report.notes).toContainEqual({ layer: "user", name: "linear", reason: "renamed", storedAs: "linear-2" });
  });

  it("skips a workspace server its repository already has and records it", async () => {
    writeSettings(
      path.join(worktree, ".zeros"),
      "settings.toml",
      `[[mcp.servers]]\nname = "Tracker"\ntransport = "http"\nurl = "https://ws.example.test/tracker"\n`,
    );
    const report = await importMcpServersFromToml(deps(seededVault()));
    expect(report.notes).toContainEqual({ layer: "workspace-local", root: worktree, name: "Tracker", reason: "repository-has-server" });
    expect(listMcpServers().filter((row) => row.name.toLowerCase() === "tracker")).toHaveLength(2);
  });

  it("ignores organisation workspaces, whose sessions never read these files", async () => {
    const orgCheckout = path.join(root, "app-org");
    git(app, "worktree", "add", "-qb", "org", orgCheckout);
    addWorkspaceRow("ws_org", app, orgCheckout, "org_1");
    writeSettings(path.join(orgCheckout, ".zeros"), "settings.toml", `[[mcp.servers]]\nname = "org-ws"\ntransport = "http"\nurl = "https://org.example.test/mcp"\n`);
    await importMcpServersFromToml(deps(seededVault()));
    expect(listMcpServers().map((row) => row.name)).not.toContain("org-ws");
  });

  it("stays on TOML while a secret value sits in a settings file", async () => {
    writeSettings(userDir, "settings.toml", `[[mcp.servers]]\nname = "gh"\ntransport = "stdio"\ncommand = "gh-mcp"\n[mcp.servers.env]\nGITHUB_TOKEN = "literal"\n`);
    const report = await importMcpServersFromToml(deps(seededVault()));
    expect(report.status).toBe("blocked");
    expect(report.blocked.join("\n")).not.toContain("literal");
    expect(listMcpServers()).toEqual([]);
    expect(flag(MCP_TOML_IMPORT_FLAG)).toBeNull();
    expect(resolveMcpServers().servers.map((server) => server.name)).toEqual(["sentry", "gh"]);
  });

  it("changes nothing with the flag off", async () => {
    openZerosDb().prepare("DELETE FROM settings WHERE key = ?").run(MCP_LOCAL_STORE_FLAG);
    const vault = seededVault();
    const snapshot = vault.snapshot();
    const run = deps(vault);
    expect((await importMcpServersFromToml(run)).status).toBe("disabled");
    expect(listMcpServers()).toEqual([]);
    expect(run.persisted).toEqual([]);
    expect(vault.snapshot()).toEqual(snapshot);
    const devOff = await resolveMcpServersForRepo(worktree);
    vi.stubEnv("ZEROS_CHANNEL", "stable");
    expect(devOff).toEqual(await resolveMcpServersForRepo(worktree));
  });

  it("is off outside the dev channel even when the setting is on", async () => {
    vi.stubEnv("ZEROS_CHANNEL", "alpha");
    expect((await importMcpServersFromToml(deps(seededVault()))).status).toBe("disabled");
    setFlag(MCP_TOML_IMPORT_FLAG, "1");
    expect(mcpLocalStoreActive()).toBe(false);
  });

  it("reads TOML again when the flag is turned off after the import", async () => {
    await importMcpServersFromToml(deps(seededVault()));
    const fromStore = await resolveMcpServersForRepo(app);
    openZerosDb().prepare("DELETE FROM settings WHERE key = ?").run(MCP_LOCAL_STORE_FLAG);
    const fromToml = await resolveMcpServersForRepo(app);
    expect(fromToml.sources).not.toContain("workspace-local");
    expect(fromStore.sources).toContain("workspace-local");
    expect(fromToml.gatewayBackends.find((backend) => backend.name === "repo-oauth")?.credentialKey).toBe(
      mcpCredentialKey(REPO_OAUTH_ID, REPO_OAUTH_URL, app),
    );
  });
});
