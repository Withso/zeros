import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openZerosDb, setZerosDbPathForTesting } from "../../db/database";
import { upsertRepoByRoot } from "../../db/projects";
import { listMcpAccounts, listMcpServerExclusions, listMcpServers, updateMcpServer } from "../../db/mcp-servers";
import { mcpAccountKey, mcpCredentialKey } from "../../agents/gateway/credential-key";
import { OAuthVault } from "../../agents/gateway/oauth-provider";
import { canonicalResourceUri } from "../../agents/gateway/oauth-url";
import { mcpResourceHeaders, resolveMcpUrl } from "../../agents/gateway/resource-headers";
import type { VaultSnapshot } from "../../agents/gateway/vault-persist";
import { resolveMcpServers, resolveMcpServersForRepo, type ResolvedMcpRegistry } from "../../agents/mcp-registry";
import { importMcpServersFromToml, type McpImportDeps } from "../mcp-import";
import { isSecretQueryParamName } from "../mcp-import-secrets";
import { MCP_LOCAL_STORE_FLAG, MCP_TOML_IMPORT_FLAG, mcpLocalStoreActive } from "../mcp-local-store";
import {
  commitMcpCredentials,
  MCP_SETTINGS_MOVING_MESSAGE,
  opMcpDeleteServer,
  opMcpSaveServer,
  withMcpSettingsLock,
  type McpSettingsCommit,
} from "../mcp-configuration";
import { saveMcpServer } from "../mcp-local-saves";

const FILES_ID = "0b5f1c43-5a8e-4c43-9a55-61f1f0a0e7d2";
const REPO_OAUTH_ID = "6f0d9a52-3c1b-4f7e-8a2d-9b4c1e5f7a30"; // gitleaks:allow — fake credential id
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

/** What a command server starts with: its saved variables come from the vault entry its key names. */
function started(server: ResolvedMcpRegistry["servers"][number], vault: OAuthVault) {
  const { credentialKey, envFromEnv, ...rest } = server as typeof server & { credentialKey?: string; envFromEnv?: Record<string, string> };
  if (rest.transport !== "stdio" || !envFromEnv) return rest;
  const saved = vault.readEntry(credentialKey!)?.env ?? {};
  return { ...rest, env: { ...rest.env, ...Object.fromEntries(Object.keys(envFromEnv).map((name) => [name, saved[name]])) } };
}

/** Credential keys move to the account and servers get a row by design; everything agents and gateways see stays the same. */
function withoutKeys(registry: ResolvedMcpRegistry, vault?: OAuthVault) {
  return {
    servers: registry.servers.map((server) => {
      if (vault) return started(server, vault);
      const { credentialKey: _key, ...rest } = server as typeof server & { credentialKey?: string };
      return rest;
    }),
    sources: registry.sources,
    gatewayBackends: registry.gatewayBackends.map(({ credentialKey: _key, serverId: _row, ...rest }) => rest),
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
    // A literal variable now starts from the vault, with the same value.
    expect(withoutKeys(userAfter, vault)).toEqual(withoutKeys(userBefore, vault));
    expect(withoutKeys(worktreeAfter, vault)).toEqual(withoutKeys(worktreeBefore, vault));
    expect(withoutKeys(evilAfter, vault)).toEqual(withoutKeys(evilBefore, vault));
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
      expect(vault.readEntry(newKey!)).toMatchObject(vault.readEntry(oldKey!)!);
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
    // D59: a literal variable moves to the vault too; the saved one keeps its value.
    expect(byName("files", false)).toMatchObject({ id: FILES_ID, env: { FILES_TOKEN: SECRET, LOG_LEVEL: SECRET } });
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

  it("carries Off tools of direct servers, command servers included, for the gateway routes (task 9)", async () => {
    await importMcpServersFromToml(deps(seededVault()));
    const files = listMcpServers({ order: "created" }).find((row) => row.name === "files" && row.repoId === null)!;
    updateMcpServer(files.id, files.version, { toolPermissions: { ...files.toolPermissions, tools: { delete_file: "off", read_file: "allow" } } });
    const registry = await resolveMcpServersForRepo(worktree);
    expect(registry.directDisabledTools?.files).toEqual(["delete_file"]);
    // The settings-file shape of a command server still has no disabled_tools.
    expect(registry.servers.find((server) => server.name === "files")).not.toHaveProperty("disabledTools");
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
    const blocked = await importMcpServersFromToml(nack);
    expect(blocked.status).toBe("blocked");
    expect(blocked.blocked).toEqual([expect.stringContaining("the vault did not confirm the write")]);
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

  it("changes nothing with the flag off", async () => {
    openZerosDb().prepare("DELETE FROM settings WHERE key = ?").run(MCP_LOCAL_STORE_FLAG);
    setFlag(MCP_LOCAL_STORE_FLAG, "0");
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

  it("is off in Production even when the setting is on", async () => {
    vi.stubEnv("ZEROS_CHANNEL", "stable");
    expect((await importMcpServersFromToml(deps(seededVault()))).status).toBe("disabled");
    setFlag(MCP_TOML_IMPORT_FLAG, "1");
    expect(mcpLocalStoreActive()).toBe(false);
  });

  it("is on in Alpha with no setting at all, and off there only with the setting at 0", async () => {
    vi.stubEnv("ZEROS_CHANNEL", "alpha");
    openZerosDb().prepare("DELETE FROM settings WHERE key = ?").run(MCP_LOCAL_STORE_FLAG);
    expect((await importMcpServersFromToml(deps(seededVault()))).status).not.toBe("disabled");
    expect(mcpLocalStoreActive()).toBe(true);
    setFlag(MCP_LOCAL_STORE_FLAG, "0");
    expect(mcpLocalStoreActive()).toBe(false);
  });

  it("reads TOML again when the flag is turned off after the import", async () => {
    await importMcpServersFromToml(deps(seededVault()));
    const fromStore = await resolveMcpServersForRepo(app);
    openZerosDb().prepare("DELETE FROM settings WHERE key = ?").run(MCP_LOCAL_STORE_FLAG);
    setFlag(MCP_LOCAL_STORE_FLAG, "0");
    const fromToml = await resolveMcpServersForRepo(app);
    expect(fromToml.sources).not.toContain("workspace-local");
    expect(fromStore.sources).toContain("workspace-local");
    expect(fromToml.gatewayBackends.find((backend) => backend.name === "repo-oauth")?.credentialKey).toBe(
      mcpCredentialKey(REPO_OAUTH_ID, REPO_OAUTH_URL, app),
    );
  });
  describe("saves around the import", () => {
    const plain = (name: string) => ({ name, transport: "http", url: `https://${name}.example.test/mcp` });
    const save = (vault: OAuthVault, name: string) => {
      const commit: McpSettingsCommit = (server, changes, root, write, previous) =>
        commitMcpCredentials(vault, server, changes, root, write, previous, async () => {});
      return saveMcpServer({ layer: "user", previous: null, server: plain(name) }, {
        commit,
        serialize: (write) => withMcpSettingsLock(() => vault, write),
        store: { vault: () => vault },
      });
    };
    const userToml = () => readFileSync(path.join(userDir, "settings.toml"), "utf8");

    it("includes a save that lands while the import waits for the vault seed", async () => {
      const vault = seededVault();
      let seeded!: () => void;
      const seed = new Promise<void>((resolve) => (seeded = resolve));
      const pending = importMcpServersFromToml(deps(vault, { vaultSeeded: () => seed }));
      await save(vault, "late");
      expect(userToml()).toContain("late");
      seeded();
      expect((await pending).status).toBe("imported");
      expect(listMcpServers({ repoId: null }).map((row) => row.name)).toContain("late");
    });

    it("puts a save queued behind the import into zeros.db instead of a file no longer read", async () => {
      const vault = seededVault();
      const before = userToml();
      const pending = importMcpServersFromToml(deps(vault));
      const late = save(vault, "late");
      expect((await pending).status).toBe("imported");
      await late;
      expect(userToml()).toBe(before);
      expect(listMcpServers({ repoId: null }).map((row) => row.name)).toContain("late");
    });

    it("still refuses a settings-file write from a caller wired without the store", async () => {
      const vault = seededVault();
      await importMcpServersFromToml(deps(vault));
      const before = userToml();
      const commit: McpSettingsCommit = (server, changes, root, write, previous) =>
        commitMcpCredentials(vault, server, changes, root, write, previous, async () => {});
      const serialize = (write: () => ReturnType<Parameters<McpSettingsCommit>[3]>) => withMcpSettingsLock(() => vault, write);
      const tracker = { name: "tracker", transport: "http", url: "https://user.example.test/tracker" };
      const files = {
        name: "files", transport: "stdio", command: "npx", args: ["-y", "files-server"], credential_id: FILES_ID,
        env: { FILES_TOKEN: SECRET, LOG_LEVEL: "info" },
      };
      await expect(opMcpSaveServer({ layer: "user", previous: null, server: plain("new-one") }, commit, serialize))
        .rejects.toMatchObject({ code: "MCP_SETTINGS_MOVING", message: MCP_SETTINGS_MOVING_MESSAGE });
      await expect(opMcpSaveServer({ layer: "user", previous: files, server: { ...files, env: { ...files.env, LOG_LEVEL: "debug" } } }, commit, serialize))
        .rejects.toMatchObject({ code: "MCP_SETTINGS_MOVING" });
      await expect(opMcpDeleteServer({ layer: "user", previous: tracker }, commit, serialize)).rejects.toMatchObject({ code: "MCP_SETTINGS_MOVING" });
      await expect(opMcpDeleteServer({ layer: "user", previous: files }, commit, serialize)).rejects.toMatchObject({ code: "MCP_SETTINGS_MOVING" });
      expect(userToml()).toBe(before);
      expect(vault.readEntry(mcpCredentialKey(FILES_ID, undefined, undefined))?.env).toEqual({ FILES_TOKEN: "files-value" });
    });

    it("leaves saves alone with the flag off", async () => {
      openZerosDb().prepare("DELETE FROM settings WHERE key = ?").run(MCP_LOCAL_STORE_FLAG);
      setFlag(MCP_LOCAL_STORE_FLAG, "0");
      setFlag(MCP_TOML_IMPORT_FLAG, "1");
      const vault = seededVault();
      const locked = vi.spyOn(vault, "exclusive");
      await save(vault, "still-toml");
      expect(userToml()).toContain("still-toml");
      expect(locked).not.toHaveBeenCalled();
    });
  });

  describe("refresh on an old key during the import", () => {
    const linearOld = () => canonicalResourceUri(LINEAR_URL);
    const rotated = { access_token: "rotated-access", token_type: "Bearer", refresh_token: "rotated-refresh" };
    const linearAccountKey = async () =>
      (await resolveMcpServersForRepo(worktree)).gatewayBackends.find((backend) => backend.name === "linear")!.credentialKey!;

    /** A tool call already queued on the old key refreshes (rotating the refresh token) after the import releases it. */
    function queueRefreshDuringCommit(vault: OAuthVault, overrides: Partial<McpImportDeps> = {}) {
      let queued = false;
      const order: string[] = [];
      const run = deps(vault, {
        persist: async (snapshot) => {
          run.persisted.push(snapshot);
          if (queued) return;
          queued = true;
          void vault.exclusive(linearOld(), async () => {
            order.push("old-key refresh");
            vault.setTokens(linearOld(), rotated);
          });
        },
        ...overrides,
      });
      return { run, order };
    }

    it("carries the rotated token to the account once the gateways have moved", async () => {
      const vault = seededVault();
      const { run, order } = queueRefreshDuringCommit(vault, {
        afterImport: async () => {
          order.push("gateways moved");
        },
      });
      const report = await importMcpServersFromToml(run);
      expect(report).toMatchObject({ status: "imported", vaultRecopies: 1 });
      expect(order).toEqual(["old-key refresh", "gateways moved"]);
      const accountKey = await linearAccountKey();
      expect(vault.getTokens(accountKey)?.refresh_token).toBe("rotated-refresh");
      expect(run.persisted.at(-1)![accountKey]?.tokens?.refresh_token).toBe("rotated-refresh");
      // The OAuth binding still matches, so the gateway keeps the rotated tokens.
      vault.bindOAuth(accountKey, undefined, "read");
      expect(vault.getTokens(accountKey)?.refresh_token).toBe("rotated-refresh");
    });

    it("keeps tokens the new gateway already refreshed on the account", async () => {
      const vault = seededVault();
      const own = { access_token: "account-access", token_type: "Bearer", refresh_token: "account-refresh" };
      const { run } = queueRefreshDuringCommit(vault, {
        afterImport: async () => {
          vault.setTokens(await linearAccountKey(), own);
        },
      });
      expect((await importMcpServersFromToml(run)).vaultRecopies).toBe(0);
      expect(vault.getTokens(await linearAccountKey())?.refresh_token).toBe("account-refresh");
    });

    it("copies nothing more when no old key changed", async () => {
      const run = deps(seededVault());
      expect((await importMcpServersFromToml(run)).vaultRecopies).toBe(0);
      expect(run.persisted).toHaveLength(1);
    });
  });

  it("keeps the earlier rule for a server whose saved values are in the Keychain, naming the value never", async () => {
    writeSettings(
      userDir,
      "settings.toml",
      `[[mcp.servers]]\nname = "runner"\ntransport = "stdio"\ncommand = "runner"\n[mcp.servers.env]\nRUNNER_API_KEY = "${SECRET}"\nAUTH_MODE = "browser-mode"\nSESSION_DIR = "/tmp/runner-dir"\nLOG_LEVEL = "info"\n`,
    );
    const report = await importMcpServersFromToml(deps(seededVault()));
    expect(report.status).toBe("blocked");
    expect(report.secretNames).toEqual([
      { layer: "user", server: "runner", kind: "env", key: "AUTH_MODE" },
      { layer: "user", server: "runner", kind: "env", key: "SESSION_DIR" },
    ]);
    const text = JSON.stringify(report);
    expect(text).not.toContain("browser-mode");
    expect(text).not.toContain("runner-dir");
    expect(report.blocked).toHaveLength(2);
    expect(report.movedKeys).toEqual([]);
    expect(report.movedKeyFiles).toEqual([]);
  });
});

describe("D59: keys typed into settings move to the vault", () => {
  const ENV_VALUE = "fake-value-1";
  const HEADER_VALUE = "Bearer fake-value-2";
  const QUERY_VALUE = "fake-value-3";
  const USERINFO_PASSWORD = "fake-value-4";
  const BASIC = `Basic ${Buffer.from(`alice:${USERINFO_PASSWORD}`).toString("base64")}`;
  const TYPED = `
[[mcp.servers]]
name = "gh"
transport = "stdio"
command = "gh-mcp"
[mcp.servers.env]
GITHUB_TOKEN = "${ENV_VALUE}"
LOG_LEVEL = "info"

[[mcp.servers]]
name = "docs"
transport = "http"
url = "https://docs.example.test/mcp"
[mcp.servers.headers]
Authorization = "${HEADER_VALUE}"

[[mcp.servers]]
name = "search"
transport = "http"
url = "https://search.example.test/mcp?api_key=${QUERY_VALUE}&mode=fast"

[[mcp.servers]]
name = "basic"
transport = "sse"
url = "https://alice:${USERINFO_PASSWORD}@basic.example.test/sse"

[[mcp.servers]]
name = "off"
transport = "stdio"
command = "off-mcp"
enabled = false
[mcp.servers.env]
OFF_SECRET = "${ENV_VALUE}"
`;
  const VALUES = [ENV_VALUE, HEADER_VALUE, "fake-value-2", QUERY_VALUE, USERINFO_PASSWORD, BASIC];

  const row = (name: string) => listMcpServers({ repoId: null }).find((server) => server.name === name)!;
  const accountKeyOf = (name: string) => mcpAccountKey(listMcpAccounts(row(name).id)[0]!.id);

  /** Every text the database holds, row by row, and the database files as written. */
  function databaseText(): string {
    const db = openZerosDb();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    const rows = tables.map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()));
    db.pragma("wal_checkpoint(TRUNCATE)");
    const files = ["zeros.db", "zeros.db-wal"].flatMap((file) => {
      try {
        return [readFileSync(path.join(root, file)).toString("latin1")];
      } catch {
        return [];
      }
    });
    return [...rows, ...files].join("\n");
  }

  beforeEach(() => {
    writeSettings(userDir, "settings.toml", TYPED);
  });

  it("moves env, header, URL query and URL userinfo keys under each server's account before saving the rows", async () => {
    const vault = seededVault();
    const before = readFileSync(path.join(userDir, "settings.toml"), "utf8");
    let rowsAtPersist: number | undefined;
    const run = deps(vault, {
      persist: async (snapshot) => {
        rowsAtPersist ??= listMcpServers({ includeDeleted: true }).length;
        run.persisted.push(snapshot);
      },
    });
    const report = await importMcpServersFromToml(run);
    expect(report.status).toBe("imported");
    // The confirmed write came before any row.
    expect(rowsAtPersist).toBe(0);
    expect(report.movedKeys).toEqual(
      expect.arrayContaining([
        { layer: "user", server: "gh", kind: "env", key: "GITHUB_TOKEN" },
        { layer: "user", server: "gh", kind: "env", key: "LOG_LEVEL" },
        { layer: "user", server: "docs", kind: "header", key: "Authorization" },
        { layer: "user", server: "search", kind: "url", key: "api_key" },
        { layer: "user", server: "basic", kind: "url", key: "userinfo" },
        { layer: "user", server: "off", kind: "env", key: "OFF_SECRET" },
      ]),
    );
    // D68: the file the keys stay typed in, so the person can be shown it once.
    expect(report.movedKeyFiles).toEqual([path.join(userDir, "settings.toml")]);

    expect(row("gh").env).toEqual({ GITHUB_TOKEN: SECRET, LOG_LEVEL: SECRET });
    expect(vault.readEntry(accountKeyOf("gh"))?.env).toEqual({ GITHUB_TOKEN: ENV_VALUE, LOG_LEVEL: "info" });
    // A header sent without the gateway would leave the key in agent config: it is brokered, as Customize saves it.
    expect(row("docs")).toMatchObject({ auth: "header", headerNames: ["Authorization"], headers: { Authorization: SECRET } });
    expect(vault.readEntry(accountKeyOf("docs"))?.headers).toEqual({ Authorization: HEADER_VALUE });
    expect(row("search").url).toBe(`https://search.example.test/mcp?api_key=${SECRET}&mode=fast`);
    expect(vault.readEntry(accountKeyOf("search"))?.query).toEqual({ api_key: QUERY_VALUE });
    expect(row("basic")).toMatchObject({ url: "https://basic.example.test/sse", auth: "header", headers: { Authorization: SECRET } });
    expect(vault.readEntry(accountKeyOf("basic"))?.headers).toEqual({ Authorization: BASIC });
    // Off stays off, and its key moved all the same.
    expect(row("off").enabled).toBe(false);
    expect(vault.readEntry(accountKeyOf("off"))?.env).toEqual({ OFF_SECRET: ENV_VALUE });
    expect(run.persisted[0]![accountKeyOf("search")]?.query).toEqual({ api_key: QUERY_VALUE });

    // The import only reads the file.
    expect(readFileSync(path.join(userDir, "settings.toml"), "utf8")).toBe(before);
    const text = databaseText();
    for (const value of VALUES) expect(text).not.toContain(value);
    expect(JSON.stringify(report)).not.toMatch(/fake-value/);
  });

  it("keeps each server working from the vault", async () => {
    const vault = seededVault();
    await importMcpServersFromToml(deps(vault));
    const registry = await resolveMcpServersForRepo(app);

    const gh = registry.servers.find((server) => server.name === "gh")!;
    expect(gh).toMatchObject({ envFromEnv: { GITHUB_TOKEN: expect.any(String) }, credentialKey: accountKeyOf("gh") });
    expect(JSON.stringify(gh)).not.toContain(ENV_VALUE);
    expect(started(gh, vault)).toMatchObject({ env: { GITHUB_TOKEN: ENV_VALUE, LOG_LEVEL: "info" } });

    // Remote servers with a moved key are fronted by the gateway, which alone adds the key.
    for (const name of ["docs", "search", "basic"]) expect(registry.servers.map((server) => server.name)).not.toContain(name);
    const backend = (name: string) => registry.gatewayBackends.find((entry) => entry.name === name)!;
    const headersOf = (name: string) => {
      const b = backend(name);
      const raw = { ...b.headers, ...Object.fromEntries([...(b.sealedHeaders ?? []), ...(b.headerNames ?? [])].map((h) => [h, SECRET])) };
      return mcpResourceHeaders({ env: b.variables, headers: raw }, vault.readEntry(b.credentialKey!));
    };
    expect(backend("docs")).toMatchObject({ auth: "header", headerNames: ["Authorization"], credentialKey: accountKeyOf("docs") });
    expect(headersOf("docs")).toEqual({ Authorization: HEADER_VALUE });
    expect(backend("search")).toMatchObject({ auth: "header", headerNames: [], credentialKey: accountKeyOf("search") });
    expect(resolveMcpUrl(backend("search").url, vault.readEntry(accountKeyOf("search")))).toBe(
      `https://search.example.test/mcp?api_key=${QUERY_VALUE}&mode=fast`,
    );
    expect(headersOf("basic")).toEqual({ Authorization: BASIC });
    expect(JSON.stringify(registry)).not.toMatch(/fake-value/);
  });

  it("puts the moved keys on the same account keys when retried, with no extra vault entries", async () => {
    const vault = seededVault();
    const keys = (snapshot: VaultSnapshot) => Object.keys(snapshot).filter((key) => key.startsWith('["mcp-account"')).sort();
    const refused = deps(vault, {
      persist: async (snapshot) => {
        refused.persisted.push(snapshot);
        throw new Error("refused");
      },
    });
    const blocked = await importMcpServersFromToml(refused);
    expect(blocked.status).toBe("blocked");
    // Every server whose key would have moved is named as waiting, never a value.
    expect(blocked.secretNames).toEqual(expect.arrayContaining([{ layer: "user", server: "gh", kind: "env", key: "GITHUB_TOKEN" }]));
    expect(blocked.blocked[0]).toContain("gh");
    expect(JSON.stringify(blocked)).not.toMatch(/fake-value/);
    // Nothing half-saved: no rows, no flag, no account entries in the live vault; TOML keeps serving the server.
    expect(listMcpServers({ includeDeleted: true })).toEqual([]);
    expect(flag(MCP_TOML_IMPORT_FLAG)).toBeNull();
    expect(keys(vault.snapshot())).toEqual([]);
    expect(resolveMcpServers().servers.find((server) => server.name === "gh")).toMatchObject({ env: { GITHUB_TOKEN: ENV_VALUE } });

    const retry = deps(vault);
    expect((await importMcpServersFromToml(retry)).status).toBe("imported");
    expect(keys(retry.persisted[0]!)).toEqual(keys(refused.persisted[0]!));
    const after = keys(vault.snapshot());
    const again = deps(vault);
    expect((await importMcpServersFromToml(again)).status).toBe("already");
    expect(again.persisted).toEqual([]);
    expect(keys(vault.snapshot())).toEqual(after);
    expect(after).toHaveLength(listMcpServers().filter((server) => listMcpAccounts(server.id).length).length);
  });

  it("restores the confirmed vault when the rows cannot be saved", async () => {
    const vault = seededVault();
    // The rows fail to commit after the vault confirmed the moved keys.
    const run = deps(vault);
    const spy = vi.spyOn(openZerosDb(), "transaction").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(importMcpServersFromToml(run)).rejects.toThrow("disk full");
    spy.mockRestore();
    expect(run.persisted).toHaveLength(2);
    expect(Object.keys(run.persisted[1]!).some((key) => key.startsWith('["mcp-account"'))).toBe(false);
    expect(flag(MCP_TOML_IMPORT_FLAG)).toBeNull();
  });

  it("waits, by name only, for keys it cannot move as written", async () => {
    writeSettings(
      userDir,
      "settings.toml",
      `[[mcp.servers]]\nname = "signed"\ntransport = "http"\nurl = "https://signed.example.test/mcp?access_token=${QUERY_VALUE}"\nauth = "oauth"\n` +
        `[[mcp.servers]]\nname = "twice"\ntransport = "http"\nurl = "https://twice.example.test/mcp?token=${QUERY_VALUE}&token=${ENV_VALUE}"\n` +
        `[[mcp.servers]]\nname = "both"\ntransport = "http"\nurl = "https://alice:${USERINFO_PASSWORD}@both.example.test/mcp"\n[mcp.servers.headers]\nauthorization = "${HEADER_VALUE}"\n`,
    );
    const report = await importMcpServersFromToml(deps(seededVault()));
    expect(report.status).toBe("blocked");
    expect(report.secretNames).toEqual([
      { layer: "user", server: "signed", kind: "url", key: "access_token" },
      { layer: "user", server: "twice", kind: "url", key: "token" },
      { layer: "user", server: "both", kind: "url", key: "userinfo" },
    ]);
    expect(JSON.stringify(report)).not.toMatch(/fake-value/);
    expect(listMcpServers()).toEqual([]);
  });

  it("keeps two servers that differ only by their key, and runs both", async () => {
    writeSettings(
      userDir,
      "settings.toml",
      `[[mcp.servers]]\nname = "search-a"\ntransport = "http"\nurl = "https://search.example.test/mcp?api_key=${QUERY_VALUE}"\n` +
        `[[mcp.servers]]\nname = "search-b"\ntransport = "http"\nurl = "https://search.example.test/mcp?api_key=${ENV_VALUE}"\n` +
        `[[mcp.servers]]\nname = "alice"\ntransport = "http"\nurl = "https://alice:${USERINFO_PASSWORD}@basic.example.test/mcp"\n` +
        `[[mcp.servers]]\nname = "bob"\ntransport = "http"\nurl = "https://bob:${QUERY_VALUE}@basic.example.test/mcp"\n`,
    );
    const vault = seededVault();
    expect((await importMcpServersFromToml(deps(vault))).status).toBe("imported");
    expect(row("search-a").url).toBe(row("search-b").url);
    expect(row("alice").url).toBe(row("bob").url);
    const registry = await resolveMcpServersForRepo(app);
    const backend = (name: string) => registry.gatewayBackends.find((entry) => entry.name === name)!;
    for (const name of ["search-a", "search-b", "alice", "bob"]) expect(backend(name)).toMatchObject({ credentialKey: accountKeyOf(name) });
    expect(resolveMcpUrl(backend("search-a").url, vault.readEntry(accountKeyOf("search-a")))).toContain(`api_key=${QUERY_VALUE}`);
    expect(resolveMcpUrl(backend("search-b").url, vault.readEntry(accountKeyOf("search-b")))).toContain(`api_key=${ENV_VALUE}`);
    expect(vault.readEntry(accountKeyOf("bob"))?.headers).toEqual({ Authorization: `Basic ${Buffer.from(`bob:${QUERY_VALUE}`).toString("base64")}` });
  });

  it("leaves values that only refer to variables where they are, as the settings file runs them", async () => {
    writeSettings(
      userDir,
      "settings.toml",
      `[[mcp.servers]]\nname = "gh"\ntransport = "http"\nurl = "https://gh.example.test/mcp"\n[mcp.servers.headers]\nAuthorization = "Bearer \${GITHUB_TOKEN}"\n` +
        `[[mcp.servers]]\nname = "cli"\ntransport = "stdio"\ncommand = "cli-mcp"\n[mcp.servers.env]\nTOKEN = "\${TOKEN}"\nLOG_LEVEL = "info"\n` +
        `[[mcp.servers]]\nname = "mixed"\ntransport = "http"\nurl = "https://mixed.example.test/mcp"\n[mcp.servers.env]\nAPI_TOKEN = "${ENV_VALUE}"\n[mcp.servers.headers]\nAuthorization = "Bearer \${env:API_TOKEN}"\nX-Team = "${HEADER_VALUE}"\n`,
    );
    const fromFiles = resolveMcpServers();
    const vault = seededVault();
    const report = await importMcpServersFromToml(deps(vault));
    expect(report.status).toBe("imported");
    expect(report.movedKeys).not.toContainEqual(expect.objectContaining({ server: "gh" }));
    expect(report.movedKeys).not.toContainEqual(expect.objectContaining({ key: "TOKEN" }));
    expect(row("gh")).toMatchObject({ auth: "none", headers: { Authorization: "Bearer ${GITHUB_TOKEN}" } });
    expect(row("cli").env).toEqual({ TOKEN: "${TOKEN}", LOG_LEVEL: SECRET });
    // The agents get the references as before and expand them from their own environment.
    const registry = resolveMcpServers();
    expect(registry.servers.find((server) => server.name === "gh")).toEqual(fromFiles.servers.find((server) => server.name === "gh"));
    expect(started(registry.servers.find((server) => server.name === "cli")!, vault)).toMatchObject({ env: { TOKEN: "${TOKEN}", LOG_LEVEL: "info" } });
    // A reference to the server's own variable resolves through the gateway once a literal moved.
    const mixed = registry.gatewayBackends.find((entry) => entry.name === "mixed")!;
    expect(mixed).toMatchObject({ headerNames: ["X-Team"], headers: { Authorization: "Bearer ${env:API_TOKEN}" } });
    const raw = { ...mixed.headers, ...Object.fromEntries((mixed.sealedHeaders ?? []).map((h) => [h, SECRET])) };
    expect(mcpResourceHeaders({ env: mixed.variables, headers: raw }, vault.readEntry(mixed.credentialKey!))).toEqual({
      Authorization: `Bearer ${ENV_VALUE}`,
      "X-Team": HEADER_VALUE,
    });
  });

  it("waits for a header reference the gateway could not expand once a literal moves", async () => {
    writeSettings(
      userDir,
      "settings.toml",
      `[[mcp.servers]]\nname = "half"\ntransport = "http"\nurl = "https://half.example.test/mcp"\n[mcp.servers.headers]\nAuthorization = "Bearer \${GITHUB_TOKEN}"\nX-Team = "${HEADER_VALUE}"\n`,
    );
    const report = await importMcpServersFromToml(deps(seededVault()));
    expect(report.status).toBe("blocked");
    expect(report.secretNames).toEqual([{ layer: "user", server: "half", kind: "header", key: "Authorization" }]);
  });

  it("imports an OAuth server whose URL has parameters that only look like credentials", async () => {
    writeSettings(
      userDir,
      "settings.toml",
      `[[mcp.servers]]\nname = "wiki"\ntransport = "http"\nurl = "https://wiki.example.test/mcp?author=sam&keyword=mcp&monkey=1&auth_mode=sso"\nauth = "oauth"\n`,
    );
    const report = await importMcpServersFromToml(deps(seededVault()));
    expect(report).toMatchObject({ status: "imported", blocked: [], secretNames: [] });
    expect(row("wiki").url).toBe("https://wiki.example.test/mcp?author=sam&keyword=mcp&monkey=1&auth_mode=sso");
  });

  it("treats whole credential words in a parameter name as credentials", () => {
    for (const name of ["api_key", "apiKey", "X-Api-Key", "apikey", "access_token", "accessToken", "client_secret", "password", "pwd", "sig", "signature", "x_auth", "auth"])
      expect(isSecretQueryParamName(name), name).toBe(true);
    for (const name of ["author", "keyword", "monkey", "auth_mode", "authority", "tokens_used", "mode"])
      expect(isSecretQueryParamName(name), name).toBe(false);
  });

  it("restores a query value byte for byte, + and escapes included", async () => {
    const written = "https://plus.example.test/mcp?api_key=fake+value%2Fone%20two&mode=a+b";
    writeSettings(userDir, "settings.toml", `[[mcp.servers]]\nname = "plus"\ntransport = "http"\nurl = "${written}"\n`);
    const vault = seededVault();
    expect((await importMcpServersFromToml(deps(vault))).status).toBe("imported");
    expect(vault.readEntry(accountKeyOf("plus"))?.query).toEqual({ api_key: "fake+value%2Fone%20two" });
    expect(resolveMcpUrl(row("plus").url!, vault.readEntry(accountKeyOf("plus")))).toBe(written);
  });

  it("refuses a URL it cannot read when it seems to hold a key, and keeps other unreadable URLs as before", async () => {
    writeSettings(
      userDir,
      "settings.toml",
      `[[mcp.servers]]\nname = "broken"\ntransport = "http"\nurl = "https://alice:${USERINFO_PASSWORD}@[bad/mcp?api_key=${QUERY_VALUE}"\n`,
    );
    const report = await importMcpServersFromToml(deps(seededVault()));
    expect(report.status).toBe("blocked");
    expect(report.secretNames).toEqual([
      { layer: "user", server: "broken", kind: "url", key: "userinfo" },
      { layer: "user", server: "broken", kind: "url", key: "api_key" },
    ]);
    expect(JSON.stringify(report)).not.toMatch(/fake-value/);
    expect(listMcpServers()).toEqual([]);

    writeSettings(userDir, "settings.toml", `[[mcp.servers]]\nname = "odd"\ntransport = "http"\nurl = "https://[bad/mcp?mode=fast"\n`);
    expect((await importMcpServersFromToml(deps(seededVault()))).status).toBe("imported");
    expect(row("odd").url).toBe("https://[bad/mcp?mode=fast");
  });

  it("writes the confirmed vault back when another run imported after the keys were written", async () => {
    const vault = seededVault();
    const keys = (snapshot: VaultSnapshot) => Object.keys(snapshot).filter((key) => key.startsWith('["mcp-account"'));
    const run = deps(vault, {
      persist: async (snapshot) => {
        // Another run finishes the import while this one waits for the vault.
        if (!run.persisted.length) setFlag(MCP_TOML_IMPORT_FLAG, "1");
        run.persisted.push(snapshot);
      },
    });
    expect((await importMcpServersFromToml(run)).status).toBe("already");
    expect(run.persisted).toHaveLength(2);
    expect(keys(run.persisted[0]!).length).toBeGreaterThan(0);
    expect(keys(run.persisted[1]!)).toEqual([]);
    expect(keys(vault.snapshot())).toEqual([]);
  });

  it("throws why the rows failed even when restoring the vault fails too", async () => {
    const vault = seededVault();
    const run = deps(vault, {
      persist: async (snapshot) => {
        run.persisted.push(snapshot);
        if (run.persisted.length > 1) throw new Error("vault unavailable");
      },
    });
    const spy = vi.spyOn(openZerosDb(), "transaction").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(importMcpServersFromToml(run)).rejects.toThrow("disk full");
    spy.mockRestore();
    expect(run.persisted).toHaveLength(2);
  });

  it("serves This computer servers to every owner's Local repository from the same rows", async () => {
    // D30/D31: This computer servers are not owned by an organisation; a historical organisation-owned Local
    // workspace in the same repository keeps reading its organisation's servers, never these files.
    const orgCheckout = path.join(root, "app-org");
    git(app, "worktree", "add", "-qb", "org", orgCheckout);
    addWorkspaceRow("ws_org", app, orgCheckout, "org_1");
    writeSettings(path.join(orgCheckout, ".zeros"), "settings.toml", `[[mcp.servers]]\nname = "gh"\ntransport = "stdio"\ncommand = "gh-mcp"\nenabled = false\n`);
    const vault = seededVault();
    const report = await importMcpServersFromToml(deps(vault));
    expect(report.status).toBe("imported");
    expect(listMcpServerExclusions(row("gh").id)).toEqual([]);
    expect(report.repositoryNotices.flatMap((notice) => notice.servers)).not.toContain("gh");
    for (const checkout of [app, worktree, orgCheckout])
      expect((await resolveMcpServersForRepo(checkout)).servers.find((server) => server.name === "gh")).toMatchObject({
        credentialKey: accountKeyOf("gh"),
      });
  });
});

describe("D60: a worktree's own server choices become the repository's", () => {
  let second: string;
  const file = (checkout: string) => path.join(checkout, ".zeros", "settings.toml");
  const at = (checkout: string, toml: string, seconds: number) => {
    writeSettings(path.join(checkout, ".zeros"), "settings.toml", toml);
    utimesSync(file(checkout), seconds, seconds);
  };
  const names = async (checkout: string) => {
    const registry = await resolveMcpServersForRepo(checkout);
    return [...registry.servers, ...registry.gatewayBackends].map((server) => server.name).sort();
  };

  beforeEach(() => {
    second = path.join(root, "app-second");
    git(app, "worktree", "add", "-qb", "second", second);
    addWorkspaceRow("ws_app_second", app, second);
  });

  it("applies a worktree's added server and its switch-off to every checkout of the repository", async () => {
    at(worktree, `${WORKSPACE_TOML}\n[[mcp.servers]]\nname = "tracker-off"\ntransport = "http"\nurl = "https://user.example.test/tracker"\nenabled = false\n`, 1_000);
    writeSettings(userDir, "settings.toml", `${USER_TOML}\n[[mcp.servers]]\nname = "tracker-off"\ntransport = "http"\nurl = "https://user.example.test/tracker-off"\n`);
    const before = await names(app);
    expect(before).not.toContain("ws-only");
    expect(before).toContain("tracker-off");

    const report = await importMcpServersFromToml(deps(seededVault()));
    expect(report.status).toBe("imported");
    for (const checkout of [app, worktree, second]) {
      expect(await names(checkout)).toContain("ws-only");
      expect(await names(checkout)).not.toContain("tracker-off");
    }
    const userRow = listMcpServers({ repoId: null }).find((server) => server.name === "tracker-off")!;
    expect(listMcpServerExclusions(userRow.id)).toHaveLength(1);
    // Told once: one notice for the repository, naming each server that changed.
    expect(report.repositoryNotices).toEqual([{ repoId: expect.any(String), root: app, servers: ["tracker-off", "ws-only"] }]);
    expect((await importMcpServersFromToml(deps(seededVault()))).repositoryNotices).toEqual([]);
  });

  it("lets the main checkout's own setting win over a worktree", async () => {
    at(worktree, `[[mcp.servers]]\nname = "repo-only"\ntransport = "stdio"\ncommand = "node"\nargs = ["srv.js"]\nenabled = false\n`, 2_000);
    // A worktree repeating the repository's entry exactly changes nothing.
    at(second, `[[mcp.servers]]\nname = "tracker"\ntransport = "http"\nurl = "https://repo.example.test/tracker"\n`, 1_000);
    const report = await importMcpServersFromToml(deps(seededVault()));
    expect(await names(worktree)).toContain("repo-only");
    expect(listMcpServers().filter((server) => server.name === "repo-only")).toEqual([expect.objectContaining({ enabled: true })]);
    expect(report.repositoryNotices).toEqual([{ repoId: expect.any(String), root: app, servers: ["repo-only"] }]);
  });

  it("lets the most recently changed worktree file win when worktrees disagree", async () => {
    const on = `[[mcp.servers]]\nname = "shared"\ntransport = "http"\nurl = "https://shared.example.test/mcp"\n`;
    const off = `${on}enabled = false\n`;
    at(worktree, off, 3_000);
    at(second, on, 1_000);
    await importMcpServersFromToml(deps(seededVault()));
    expect(listMcpServers().filter((server) => server.name === "shared")).toEqual([expect.objectContaining({ enabled: false })]);
    for (const checkout of [app, worktree, second]) expect(await names(checkout)).not.toContain("shared");
  });

  it("is the same with the newer file on the other worktree", async () => {
    const on = `[[mcp.servers]]\nname = "shared"\ntransport = "http"\nurl = "https://shared.example.test/mcp"\n`;
    at(worktree, `${on}enabled = false\n`, 1_000);
    at(second, on, 3_000);
    const report = await importMcpServersFromToml(deps(seededVault()));
    expect(listMcpServers().filter((server) => server.name === "shared")).toEqual([expect.objectContaining({ enabled: true })]);
    for (const checkout of [app, worktree, second]) expect(await names(checkout)).toContain("shared");
    expect(report.repositoryNotices[0]!.servers).toEqual(["shared"]);
  });
});
