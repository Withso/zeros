import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openZerosDb, setZerosDbPathForTesting } from "../../db/database";
import { projectIdForRoot, upsertRepoByRoot } from "../../db/projects";
import { getMcpServer, insertMcpServer, listMcpAccounts, listMcpServers, updateMcpAccount, updateMcpServer } from "../../db/mcp-servers";
import { mcpAccountKey, mcpCredentialKey } from "../../agents/gateway/credential-key";
import { OAuthVault } from "../../agents/gateway/oauth-provider";
import type { VaultSnapshot } from "../../agents/gateway/vault-persist";
import { resolveMcpServers, resolveMcpServersForRepo } from "../../agents/mcp-registry";
import { WorkspaceService } from "../../workspace/service";
import { importMcpServersFromToml } from "../mcp-import";
import { MCP_LOCAL_STORE_FLAG } from "../mcp-local-store";
import { commitMcpCredentials, MCP_SERVER_CHANGED_MESSAGE, MCP_SERVER_NAME_TAKEN_MESSAGE, withMcpSettingsLock, type McpSettingsCommit } from "../mcp-configuration";
import {
  allowStoredMcpTool,
  changeStoredMcpAccount,
  deleteMcpServer,
  listStoredMcpAccounts,
  MCP_ACCOUNT_ONLY_MESSAGE,
  listStoredMcpUsedIn,
  MCP_RESTORE_WINDOW_MS,
  mcpCloudMaterial,
  mcpAccountSignIn,
  moveStoredMcpServerToCloud,
  mcpMoveToCloudInputSchema,
  purgeExpiredMcpServers,
  recordStoredMcpCheck,
  restoreStoredMcpServer,
  saveMcpServer,
  setStoredMcpLogo,
  setStoredMcpUsedIn,
  withStoredMcpServers,
  type McpCloudUpload,
  type McpLocalStoreDeps,
  type McpSettingsWriters,
} from "../mcp-local-saves";
import { opSettingsRead } from "../ops";
import { mcpSaveInputSchema } from "../mcp-configuration";
import { mcpResourceHeaders } from "../../agents/gateway/resource-headers";
import type { CloudMcpExtension } from "../../../renderer/features/agent-extensions/mcp-cloud-api";
import { cloudRows, localServerFromCloud } from "../../../renderer/features/agent-extensions/customize/mcp-view-sources";
import { pngLogo } from "../../../renderer/features/agent-extensions/__tests__/mcp-custom-logo-fixture";

const SECRET = "${zeros.secret}";
const FILES_ID = "0b5f1c43-5a8e-4c43-9a55-61f1f0a0e7d2";
// Short, obvious fakes: never a realistic credential.
const FILES_VALUE = "files-value";
const NEW_VALUE = "fake-value-1";
const MINTED_ID = "7d4c2a10-1b2c-4d3e-8f40-5a6b7c8d9e01";

const USER_TOML = `
[[mcp.servers]]
name = "tracker"
transport = "http"
url = "https://user.example.test/tracker"

[[mcp.servers]]
name = "files"
transport = "stdio"
command = "npx"
args = ["-y", "files-server"]
credential_id = "${FILES_ID}"
[mcp.servers.env]
FILES_TOKEN = "${SECRET}"
LOG_LEVEL = "info"
`;

let root: string;
let userDir: string;
let app: string;
let vault: OAuthVault;
let persisted: VaultSnapshot[];
let reloads: Array<{ credentials: boolean }>;
const inheritedDataDir = process.env.ZEROS_DATA_DIR;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function setFlag(key: string, value: string): void {
  openZerosDb().prepare("INSERT INTO settings (key, value, scope) VALUES (?, ?, 'local')").run(key, value);
}

function store(overrides: Partial<McpLocalStoreDeps> = {}): McpLocalStoreDeps {
  return {
    vault: () => vault,
    persist: async (snapshot) => {
      persisted.push(snapshot);
    },
    afterWrite: (change) => reloads.push(change),
    ...overrides,
  };
}

function writers(overrides: Partial<McpLocalStoreDeps> = {}): McpSettingsWriters {
  const commit: McpSettingsCommit = (server, changes, repoRoot, write, previous, locked) =>
    commitMcpCredentials(vault, server, changes, repoRoot, write, previous, async () => {}, locked);
  return { commit, serialize: (write) => withMcpSettingsLock(() => vault, write), store: store(overrides) };
}

const userToml = () => readFileSync(path.join(userDir, "settings.toml"), "utf8");
const userServers = () => withStoredMcpServers(opSettingsRead("user"), undefined).doc.mcp as { servers: Array<Record<string, unknown>> };
const entry = (name: string) => userServers().servers.find((server) => server.name === name)!;
const rawRow = (id: string) => JSON.stringify(openZerosDb().prepare("SELECT * FROM mcp_servers WHERE id = ?").get(id));

beforeEach(async () => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "zeros-mcp-saves-")));
  userDir = path.join(root, "user");
  mkdirSync(userDir, { recursive: true });
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", userDir);
  vi.stubEnv("ZEROS_CHANNEL", "dev");
  process.env.ZEROS_DATA_DIR = path.join(root, "data");
  setZerosDbPathForTesting(path.join(root, "zeros.db"));
  app = path.join(root, "app");
  mkdirSync(app);
  git(app, "init", "-q", "-b", "main");
  writeFileSync(path.join(app, ".gitignore"), ".zeros/settings.local.toml\n.zeros/settings.toml\n");
  git(app, "add", ".gitignore");
  git(app, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-qm", "init");
  upsertRepoByRoot({ repoRoot: app, name: "app" });
  writeFileSync(path.join(userDir, "settings.toml"), USER_TOML);
  persisted = [];
  reloads = [];
  vault = new OAuthVault();
  vault.replaceEntry(mcpCredentialKey(FILES_ID, undefined, undefined), { env: { FILES_TOKEN: FILES_VALUE } });
  setFlag(MCP_LOCAL_STORE_FLAG, "1");
  const report = await importMcpServersFromToml({ vault, vaultSeeded: () => Promise.resolve(), persist: async () => {} });
  expect(report.status).toBe("imported");
});

afterEach(() => {
  setZerosDbPathForTesting(null);
  vi.unstubAllEnvs();
  process.env.ZEROS_DATA_DIR = inheritedDataDir;
  rmSync(root, { recursive: true, force: true });
});

describe("This computer MCP saves with the local store active", () => {
  it("saves a new server into zeros.db with its secret in the vault under the account key, never in TOML", async () => {
    const before = { text: userToml(), mtime: statSync(path.join(userDir, "settings.toml")).mtimeMs };
    const server = { credential_id: MINTED_ID, name: "notes", transport: "stdio", command: "notes-mcp", env: { NOTES_TOKEN: SECRET, MODE: "fast" } };
    const result = await saveMcpServer({ layer: "user", previous: null, server, secrets: { env: { NOTES_TOKEN: NEW_VALUE } } }, writers());

    const row = getMcpServer(MINTED_ID)!;
    expect(row).toMatchObject({ name: "notes", source: "added", repoId: null, env: { NOTES_TOKEN: SECRET, MODE: "fast" } });
    const [account] = listMcpAccounts(MINTED_ID);
    expect(account?.isDefault).toBe(true);
    expect(vault.readEntry(mcpAccountKey(account!.id))?.env).toEqual({ NOTES_TOKEN: NEW_VALUE });
    expect(persisted.at(-1)?.[mcpAccountKey(account!.id)]?.env).toEqual({ NOTES_TOKEN: NEW_VALUE });
    expect(rawRow(MINTED_ID)).not.toContain(NEW_VALUE);

    // Same result shape as a settings-file save, read back exactly as the editor will send it as `previous`.
    const saved = (result.doc.mcp as { servers: Array<Record<string, unknown>> }).servers.find((s) => s.name === "notes");
    expect(saved).toEqual({ ...server, tool_permissions: { v: 1 } });
    expect(entry("notes")).toEqual({ ...server, tool_permissions: { v: 1 } });
    expect(result.path).toBe(opSettingsRead("user").path);
    expect(result.path).toMatch(/zeros\.db#user$/);

    const registered = resolveMcpServers().servers.find((s) => s.name === "notes") as { credentialKey?: string; envFromEnv?: unknown };
    expect(registered.credentialKey).toBe(mcpAccountKey(account!.id));
    expect(reloads).toEqual([{ credentials: true }]);
    expect({ text: userToml(), mtime: statSync(path.join(userDir, "settings.toml")).mtimeMs }).toEqual(before);
  });

  it("gives a header server an account and seals its header in the vault, not the row", async () => {
    const server = { name: "search", transport: "http", url: "https://search.example.test/mcp", auth: "header", header_name: "X-Fake", headers: { "X-Fake": SECRET } };
    await saveMcpServer({ layer: "user", previous: null, server, secrets: { headers: { "X-Fake": NEW_VALUE } } }, writers());
    const row = listMcpServers().find((r) => r.name === "search")!;
    const [account] = listMcpAccounts(row.id);
    expect(vault.readEntry(mcpAccountKey(account!.id))?.headers).toEqual({ "X-Fake": NEW_VALUE });
    expect(rawRow(row.id)).not.toContain(NEW_VALUE);
    expect(resolveMcpServers().gatewayBackends.find((b) => b.name === "search")?.credentialKey).toBe(mcpAccountKey(account!.id));
    // No address or name yet: an Ask card names no account. Then its address, else its name (Cust-MCP-Chat #1).
    expect(resolveMcpServers().gatewayBackends.find((b) => b.name === "search")).not.toHaveProperty("account");
    updateMcpAccount(account!.id, { label: "Work" });
    expect(resolveMcpServers().gatewayBackends.find((b) => b.name === "search")?.account).toBe("Work");
    updateMcpAccount(account!.id, { identity: "ada@acme.example" });
    expect(resolveMcpServers().gatewayBackends.find((b) => b.name === "search")?.account).toBe("ada@acme.example");
    expect(entry("search")).toEqual({ ...server, credential_id: row.id, tool_permissions: { v: 1 } });
    expect(userToml()).toBe(USER_TOML);
  });

  it("edits at the version the editor read and keeps saved secrets", async () => {
    const files = entry("files");
    const version = getMcpServer(FILES_ID)!.version;
    await saveMcpServer({ layer: "user", previous: files, server: { ...files, env: { FILES_TOKEN: SECRET, LOG_LEVEL: "debug" } } }, writers());
    expect(getMcpServer(FILES_ID)).toMatchObject({ version: version + 1, env: { FILES_TOKEN: SECRET, LOG_LEVEL: "debug" } });
    const [account] = listMcpAccounts(FILES_ID);
    expect(vault.readEntry(mcpAccountKey(account!.id))?.env).toEqual({ FILES_TOKEN: FILES_VALUE });

    // The editor still holds the old entry: a typed conflict, and nothing changes.
    await expect(saveMcpServer({ layer: "user", previous: files, server: { ...files, enabled: false } }, writers()))
      .rejects.toMatchObject({ code: "MCP_SERVER_CHANGED", message: MCP_SERVER_CHANGED_MESSAGE });
    expect(getMcpServer(FILES_ID)!.version).toBe(version + 1);
  });

  it("refuses a name another live server uses in the same scope, ignoring case", async () => {
    const tracker = entry("tracker");
    await expect(saveMcpServer({ layer: "user", previous: null, server: { ...tracker, name: "Tracker" } }, writers()))
      .rejects.toMatchObject({ code: "MCP_SERVER_NAME_TAKEN", message: MCP_SERVER_NAME_TAKEN_MESSAGE });
    await expect(saveMcpServer({ layer: "user", previous: tracker, server: { ...tracker, name: "files" } }, writers()))
      .rejects.toMatchObject({ code: "MCP_SERVER_NAME_TAKEN" });
    expect(listMcpServers().map((row) => row.name).sort()).toEqual(["files", "tracker"]);
  });

  it("saves a repository's server as a row of that repository", async () => {
    const server = { name: "tracker", transport: "http", url: "https://repo.example.test/tracker" };
    const result = await saveMcpServer({ layer: "repo-local", repoRoot: app, previous: null, server }, writers());
    const row = listMcpServers().find((r) => r.repoId !== null)!;
    expect(row).toMatchObject({ name: "tracker", repoId: projectIdForRoot(app), source: "added" });
    // Every stored server reads back with its row id, so the editor saves it again by that id.
    expect((result.doc.mcp as { servers: unknown[] }).servers).toEqual([{ ...server, credential_id: row.id, tool_permissions: { v: 1 } }]);
    expect(result.savedId).toBe(row.id);
    expect(withStoredMcpServers(opSettingsRead("repo-local", app), app).doc.mcp).toEqual({ servers: [{ ...server, credential_id: row.id, tool_permissions: { v: 1 } }] });
    // The repository's row wins there; every other repository keeps the user server.
    expect((await resolveMcpServersForRepo(app)).servers.filter((s) => s.name === "tracker")).toEqual([
      expect.objectContaining({ url: "https://repo.example.test/tracker" }),
    ]);
    expect(resolveMcpServers().servers.find((s) => s.name === "tracker")).toMatchObject({ url: "https://user.example.test/tracker" });
    expect(reloads).toEqual([{ credentials: false }]);
    expect(existsInRepo()).toBe(false);
  });

  it("reads when each stored server was added, by name, beside the layer's servers and a save's result", async () => {
    const added = (id: string) => `${(openZerosDb().prepare("SELECT created_at FROM mcp_servers WHERE id = ?").get(id) as { created_at: string }).created_at.replace(" ", "T")}Z`;
    openZerosDb().prepare("UPDATE mcp_servers SET created_at = '2026-12-02 09:30:00' WHERE id = ?").run(FILES_ID);
    const read = withStoredMcpServers(opSettingsRead("user"), undefined);
    const tracker = listMcpServers().find((row) => row.name === "tracker")!;
    expect(read.mcpServersAddedAt).toEqual({ files: "2026-12-02T09:30:00Z", tracker: added(tracker.id) });
    const server = { name: "Search", transport: "http", url: "https://repo.example.test/search" };
    const result = await saveMcpServer({ layer: "repo-local", repoRoot: app, previous: null, server }, writers());
    const row = listMcpServers().find((r) => r.repoId !== null)!;
    // Names are unique per layer whatever their case; the key is the lowercase name.
    expect(result.mcpServersAddedAt).toEqual({ search: added(row.id) });
    expect(withStoredMcpServers(opSettingsRead("repo-local", app), app).mcpServersAddedAt).toEqual({ search: added(row.id) });
  });

  it("keeps the tool a server was imported from and reads it beside the layer (Metadata › Source)", async () => {
    const server = { name: "Linear", transport: "http", url: "https://linear.example.test/mcp" };
    const result = await saveMcpServer({ layer: "user", previous: null, server, importedFrom: "Cursor" }, writers());
    expect(listMcpServers().find((row) => row.name === "Linear")?.source).toBe("imported:tool:Cursor");
    // Only imported servers are named; one moved from settings.toml or added by hand reads "Added by you".
    expect(result.mcpServersImportedFrom).toEqual({ linear: "Cursor" });
    expect(withStoredMcpServers(opSettingsRead("user"), undefined).mcpServersImportedFrom).toEqual({ linear: "Cursor" });
    // An edit never changes where it came from.
    const saved = (result.doc.mcp as { servers: Array<Record<string, unknown>> }).servers.find((entry) => entry.name === "Linear")!;
    await saveMcpServer({ layer: "user", previous: saved, server: { ...saved, enabled: false }, importedFrom: "Codex" }, writers());
    expect(listMcpServers().find((row) => row.name === "Linear")?.source).toBe("imported:tool:Cursor");
    expect(mcpSaveInputSchema.safeParse({ layer: "user", previous: null, server, importedFrom: "Cursor" }).success).toBe(true);
    expect(mcpSaveInputSchema.safeParse({ layer: "user", previous: null, server, importedFrom: "a".repeat(65) }).success).toBe(false);
  });

  it("saves a worktree's repository server under the main checkout's id, where the registry reads it", async () => {
    const worktree = path.join(root, "app-feature");
    git(app, "worktree", "add", "-q", "-b", "feature", worktree);
    const server = { name: "search", transport: "http", url: "https://repo.example.test/search" };
    const result = await saveMcpServer({ layer: "repo-local", repoRoot: worktree, previous: null, server }, writers());
    const row = listMcpServers().find((r) => r.repoId !== null)!;
    expect(row).toMatchObject({ name: "search", repoId: projectIdForRoot(app) });
    expect((result.doc.mcp as { servers: unknown[] }).servers).toEqual([{ ...server, credential_id: row.id, tool_permissions: { v: 1 } }]);
    expect(withStoredMcpServers(opSettingsRead("repo-local", worktree), worktree).doc.mcp).toEqual({
      servers: [{ ...server, credential_id: row.id, tool_permissions: { v: 1 } }],
    });
    for (const folder of [app, worktree])
      expect((await resolveMcpServersForRepo(folder)).servers.filter((s) => s.name === "search")).toEqual([
        expect.objectContaining({ url: "https://repo.example.test/search" }),
      ]);
  });

  it("soft-deletes: the server leaves the registry at once and its vault entry stays for restore", async () => {
    const [account] = listMcpAccounts(FILES_ID);
    const result = await deleteMcpServer({ layer: "user", previous: entry("files") }, writers());
    expect(result.removedId).toBe(FILES_ID);
    expect(getMcpServer(FILES_ID)).toBeNull();
    expect(getMcpServer(FILES_ID, { includeDeleted: true })?.deletedAt).not.toBeNull();
    expect(resolveMcpServers().servers.map((s) => s.name)).toEqual(["tracker"]);
    expect(userServers().servers.map((s) => s.name)).toEqual(["tracker"]);
    // The import moved the literal LOG_LEVEL into the same entry (D59).
    expect(vault.readEntry(mcpAccountKey(account!.id))?.env).toEqual({ FILES_TOKEN: FILES_VALUE, LOG_LEVEL: "info" });
    expect(userToml()).toBe(USER_TOML);

    const restored = await restoreStoredMcpServer({ id: FILES_ID }, store());
    expect(restored).toMatchObject({ id: FILES_ID, layer: "user", server: { credential_id: FILES_ID, name: "files" } });
    const registered = resolveMcpServers().servers.find((s) => s.name === "files") as { credentialKey?: string };
    expect(registered.credentialKey).toBe(mcpAccountKey(account!.id));
    expect(reloads).toEqual([{ credentials: true }, { credentials: true }]);
  });

  it("restores under a new name when the old one was taken, and only within 30 days", async () => {
    await deleteMcpServer({ layer: "user", previous: entry("files") }, writers());
    await saveMcpServer({ layer: "user", previous: null, server: { name: "files", transport: "stdio", command: "other" } }, writers());
    await expect(restoreStoredMcpServer({ id: FILES_ID }, store())).rejects.toMatchObject({ code: "MCP_SERVER_NAME_TAKEN" });
    const late = () => Date.now() + MCP_RESTORE_WINDOW_MS + 60_000;
    await expect(restoreStoredMcpServer({ id: FILES_ID, name: "files-2" }, store(), late)).rejects.toThrow("too long ago");
    await restoreStoredMcpServer({ id: FILES_ID, name: "files-2" }, store());
    expect(getMcpServer(FILES_ID)?.name).toBe("files-2");
    await expect(restoreStoredMcpServer({ id: FILES_ID }, store())).rejects.toThrow("can’t be restored");
  });

  it("leaves no row when the vault write is refused", async () => {
    const server = { credential_id: MINTED_ID, name: "notes", transport: "stdio", command: "notes-mcp", env: { NOTES_TOKEN: SECRET } };
    const refuse = { persist: async () => Promise.reject(new Error("refused")) };
    await expect(saveMcpServer({ layer: "user", previous: null, server, secrets: { env: { NOTES_TOKEN: NEW_VALUE } } }, writers(refuse)))
      .rejects.toThrow("refused");
    expect(getMcpServer(MINTED_ID, { includeDeleted: true })).toBeNull();
    expect(Object.values(vault.snapshot()).some((saved) => saved.env?.NOTES_TOKEN === NEW_VALUE)).toBe(false);
    expect(reloads).toEqual([]);
  });

  it("keeps mcp.restoreServer on this device", async () => {
    const service = new WorkspaceService(root);
    service.setMcpLocalStore(store());
    await expect(service.handle("mcp.restoreServer", { id: FILES_ID }, { remote: true, hostLocalResources: true })).rejects.toThrow("on this device");
    await expect(service.handle("mcp.restoreServer", { id: FILES_ID }, { hostLocalResources: false })).rejects.toThrow("on this device");
    await deleteMcpServer({ layer: "user", previous: entry("files") }, writers());
    await expect(service.handle("mcp.restoreServer", { id: FILES_ID }, { hostLocalResources: true })).resolves.toMatchObject({ id: FILES_ID });
  });
});

describe("a This computer server's chosen logo (Cust-MCP-Add-flows #2)", () => {
  const logo = pngLogo();
  const version = (id: string) => getMcpServer(id)!.version;

  it("keeps it in zeros.db, reads it beside the layer by name, and Reset forgets it", async () => {
    const before = version(FILES_ID);
    const result = await setStoredMcpLogo({ layer: "user", name: "Files", logo }, store());
    expect(getMcpServer(FILES_ID)!.logo).toEqual({ src: logo });
    expect(result.mcpServersLogo).toEqual({ files: logo });
    expect(withStoredMcpServers(opSettingsRead("user"), undefined).mcpServersLogo).toEqual({ files: logo });
    // The editor's entry is unchanged, so an open edit still saves.
    expect(entry("files")).not.toHaveProperty("logo");
    expect(version(FILES_ID)).toBe(before + 1);
    const reset = await setStoredMcpLogo({ layer: "user", name: "files", logo: null }, store());
    expect(getMcpServer(FILES_ID)!.logo).toBeNull();
    expect(reset.mcpServersLogo).toEqual({});
  });

  it("keeps the logo through an edit of the server", async () => {
    await setStoredMcpLogo({ layer: "user", name: "files", logo }, store());
    const saved = entry("files");
    await saveMcpServer({ layer: "user", previous: saved, server: { ...saved, enabled: false } }, writers());
    expect(getMcpServer(FILES_ID)).toMatchObject({ enabled: false, logo: { src: logo } });
  });

  it("sets a repository server's logo in that repository only", async () => {
    await saveMcpServer({ layer: "repo-local", repoRoot: app, previous: null, server: { name: "files", transport: "http", url: "https://repo.example.test/files" } }, writers());
    const result = await setStoredMcpLogo({ layer: "repo-local", repoRoot: app, name: "files", logo }, store());
    expect(result.mcpServersLogo).toEqual({ files: logo });
    expect(getMcpServer(FILES_ID)!.logo).toBeNull();
  });

  it("refuses an SVG, a large image or a server that is gone", async () => {
    const svg = `data:image/svg+xml;base64,${btoa("<svg xmlns='http://www.w3.org/2000/svg'/>")}`;
    await expect(setStoredMcpLogo({ layer: "user", name: "files", logo: svg }, store())).rejects.toThrow("PNG");
    await expect(setStoredMcpLogo({ layer: "user", name: "files", logo: pngLogo(512, 512) }, store())).rejects.toThrow("PNG");
    await expect(setStoredMcpLogo({ layer: "user", name: "missing", logo }, store())).rejects.toThrow("no longer on this computer");
    expect(() => updateMcpServer(FILES_ID, version(FILES_ID), { logo: { src: svg } })).toThrow("logo");
    expect(getMcpServer(FILES_ID)!.logo).toBeNull();
  });

  it("keeps mcp.setLogo on this device", async () => {
    const service = new WorkspaceService(root);
    service.setMcpLocalStore(store());
    const params = { layer: "user", name: "files", logo };
    await expect(service.handle("mcp.setLogo", params, { remote: true, hostLocalResources: true })).rejects.toThrow("on this device");
    await expect(service.handle("mcp.setLogo", params, { hostLocalResources: false })).rejects.toThrow("on this device");
    await expect(service.handle("mcp.setLogo", params, { hostLocalResources: true })).resolves.toMatchObject({ mcpServersLogo: { files: logo } });
  });
});

describe("tools set to Ask on a This computer server (B16)", () => {
  const linear = () => insertMcpServer({ name: "linear", transport: "http", url: "https://linear.example.test/mcp", auth: "header",
    headerName: "Authorization", source: "added", toolPermissions: { defaults: { write: "ask" }, tools: { delete_issue: "off", list_issues: "ask" } } });

  it("hands the gateway its Ask and group rules and its row, so the gateway can ask and save Always allow", () => {
    const row = linear();
    const backend = resolveMcpServers().gatewayBackends.find((server) => server.name === "linear")!;
    expect(backend).toMatchObject({ storeId: row.id, disabledTools: ["delete_issue"],
      toolPermissions: { defaults: { write: "ask" }, tools: { list_issues: "ask" } } });
  });

  it("names a server by its row for a session's list of tools, whether it has rules or not", () => {
    const row = linear();
    const plain = insertMcpServer({ name: "notes", transport: "http", url: "https://notes.example.test/mcp", auth: "header", headerName: "Authorization", source: "added" });
    expect(resolveMcpServers().gatewayBackends.map(({ name, serverId }) => [name, serverId])).toEqual(
      expect.arrayContaining([["linear", row.id], ["notes", plain.id]]));
  });

  it("shows Customize its Ask and group rules in the control plane's form, and takes them back the same way", async () => {
    const row = linear();
    expect(entry("linear")).toMatchObject({ disabled_tools: ["delete_issue"],
      tool_permissions: { v: 1, defaults: { changes: "ask" }, tools: { delete_issue: "off", list_issues: "ask" } } });
    const previous = entry("linear");
    await saveMcpServer({ layer: "user", previous, server: previous,
      toolPermissions: { v: 1, defaults: { read_only: "allow", changes: "off" }, tools: { list_issues: "allow", create_issue: "ask" } } }, writers());
    expect(getMcpServer(row.id)!.toolPermissions).toEqual({ defaults: { read: "allow", write: "off" }, tools: { list_issues: "allow", create_issue: "ask" } });
    expect(entry("linear")).toMatchObject({ tool_permissions: { v: 1, defaults: { read_only: "allow", changes: "off" }, tools: { list_issues: "allow", create_issue: "ask" } } });
    // An edit that doesn't send them keeps them.
    const edited = entry("linear");
    await saveMcpServer({ layer: "user", previous: edited, server: { ...edited, url: "https://linear.example.test/v2" } }, writers());
    expect(getMcpServer(row.id)!.toolPermissions).toEqual({ defaults: { read: "allow", write: "off" }, tools: { list_issues: "allow", create_issue: "ask" } });
  });

  it("keeps Off in disabled_tools beside the full rules, for editors that read only that", () => {
    insertMcpServer({ name: "plain", transport: "http", url: "https://plain.example.test/mcp", auth: "header", headerName: "Authorization",
      source: "added", toolPermissions: { tools: { drop: "off" } } });
    expect(entry("plain")).toMatchObject({ disabled_tools: ["drop"], tool_permissions: { v: 1, tools: { drop: "off" } } });
  });

  it("Always allow makes that one tool Allow and keeps every other rule", () => {
    const row = linear();
    expect(allowStoredMcpTool(row.id, "create_issue")?.toolPermissions).toEqual({ defaults: { write: "ask" },
      tools: { delete_issue: "off", list_issues: "ask", create_issue: "allow" } });
    expect(allowStoredMcpTool(row.id, "list_issues")?.toolPermissions.tools?.list_issues).toBe("allow");
    expect(allowStoredMcpTool(row.id, "delete_issue")).toBeNull();
    expect(getMcpServer(row.id)!.toolPermissions.tools?.delete_issue).toBe("off");
    expect(allowStoredMcpTool("6b0f4a52-0000-4000-8000-000000000000", "x")).toBeNull();
  });
});

describe("Used in for This computer servers (D45, D85)", () => {
  const trackerIn = async (folder: string) => (await resolveMcpServersForRepo(folder)).servers.filter((s) => s.name === "tracker");

  it("turns a server off for one repository only: a Local chat there no longer gets it, everywhere else still does", async () => {
    const other = path.join(root, "other");
    mkdirSync(other);
    git(other, "init", "-q", "-b", "main");
    expect(await trackerIn(app)).toHaveLength(1);
    await setStoredMcpUsedIn({ name: "Tracker", repoRoots: [app], used: false }, store());
    expect(await trackerIn(app)).toEqual([]);
    expect(await trackerIn(other)).toHaveLength(1);
    expect(resolveMcpServers().servers.some((s) => s.name === "tracker")).toBe(true);
    expect(listStoredMcpUsedIn({ repoRoots: [app, other] })).toEqual({
      available: true,
      repositories: [{ repoRoot: app, off: ["tracker"] }, { repoRoot: other, off: [] }],
      newRepositoriesOff: [],
    });
    // Gateways and sessions reload, as for any This computer change.
    expect(reloads).toEqual([{ credentials: false }]);

    await setStoredMcpUsedIn({ name: "tracker", repoRoots: [app], used: true }, store());
    expect(await trackerIn(app)).toHaveLength(1);
    expect(listStoredMcpUsedIn({ repoRoots: [app] }).repositories).toEqual([{ repoRoot: app, off: [] }]);
  });

  it("names the servers Used in leaves out for the chat's Tools list, unless another server runs that name (U6)", async () => {
    const other = path.join(root, "other");
    mkdirSync(other);
    git(other, "init", "-q", "-b", "main");
    expect((await resolveMcpServersForRepo(app)).offHere).toBeUndefined();
    await setStoredMcpUsedIn({ name: "tracker", repoRoots: [app], used: false }, store());
    expect((await resolveMcpServersForRepo(app)).offHere).toEqual(["tracker"]);
    expect((await resolveMcpServersForRepo(other)).offHere).toBeUndefined();
    expect(resolveMcpServers().offHere).toBeUndefined();
    // The repository's own server of that name runs there instead.
    await saveMcpServer({ layer: "repo-local", repoRoot: app, previous: null, server: { name: "tracker", transport: "http", url: "https://repo.example.test/tracker" } }, writers());
    expect((await resolveMcpServersForRepo(app)).offHere).toBeUndefined();
  });

  it("names a server New repositories leaves out of a repository added later as off there (U6)", async () => {
    const later = path.join(root, "later");
    mkdirSync(later);
    git(later, "init", "-q", "-b", "main");
    await setStoredMcpUsedIn({ name: "tracker", newRepositories: false, repoRoots: [app] }, store());
    expect((await resolveMcpServersForRepo(later)).offHere).toEqual(["tracker"]);
    expect((await resolveMcpServersForRepo(app)).offHere).toBeUndefined();
  });

  it("New repositories off: a Local chat in a repository added later doesn't get it, the ones listed as used still do", async () => {
    const other = path.join(root, "other"), later = path.join(root, "later");
    for (const folder of [other, later]) {
      mkdirSync(folder);
      git(folder, "init", "-q", "-b", "main");
    }
    await setStoredMcpUsedIn({ name: "tracker", repoRoots: [other], used: false }, store());
    await setStoredMcpUsedIn({ name: "Tracker", newRepositories: false, repoRoots: [app, other] }, store());
    expect(await trackerIn(app)).toHaveLength(1);
    expect(await trackerIn(other)).toEqual([]);
    expect(await trackerIn(later)).toEqual([]);
    expect(listStoredMcpUsedIn({ repoRoots: [app, later] })).toEqual({
      available: true,
      repositories: [{ repoRoot: app, off: [] }, { repoRoot: later, off: ["tracker"] }],
      newRepositoriesOff: ["tracker"],
    });
    // Choosing it there turns it on; New repositories on again uses it everywhere but the excluded one.
    await setStoredMcpUsedIn({ name: "tracker", repoRoots: [later], used: true }, store());
    expect(await trackerIn(later)).toHaveLength(1);
    await setStoredMcpUsedIn({ name: "tracker", newRepositories: true, repoRoots: [] }, store());
    expect(listStoredMcpUsedIn({ repoRoots: [later] }).newRepositoriesOff).toEqual([]);
    expect(await trackerIn(other)).toEqual([]);
    expect(await trackerIn(app)).toHaveLength(1);
    expect(reloads).toHaveLength(4);
  });

  it("keys a worktree's choice to its main checkout, where the registry reads it", async () => {
    const worktree = path.join(root, "app-feature");
    git(app, "worktree", "add", "-q", "-b", "feature", worktree);
    await setStoredMcpUsedIn({ name: "tracker", repoRoots: [worktree], used: false }, store());
    expect(await trackerIn(app)).toEqual([]);
    expect(await trackerIn(worktree)).toEqual([]);
    expect(listStoredMcpUsedIn({ repoRoots: [app] }).repositories).toEqual([{ repoRoot: app, off: ["tracker"] }]);
  });

  it("changes only servers for every repository, and only with the local store on", async () => {
    await saveMcpServer({ layer: "repo-local", repoRoot: app, previous: null, server: { name: "search", transport: "http", url: "https://repo.example.test/search" } }, writers());
    await expect(setStoredMcpUsedIn({ name: "search", repoRoots: [app], used: false }, store())).rejects.toThrow("no longer on this computer");
    // Production keeps This computer servers in settings files, where Used in has nowhere to live.
    vi.stubEnv("ZEROS_CHANNEL", "stable");
    expect(listStoredMcpUsedIn({ repoRoots: [app] })).toEqual({ available: false, repositories: [] });
    await expect(setStoredMcpUsedIn({ name: "tracker", repoRoots: [app], used: false }, store())).rejects.toThrow("new settings storage");
  });

  it("keeps mcp.setUsedIn and mcp.usedIn on this device", async () => {
    const service = new WorkspaceService(root);
    service.setMcpLocalStore(store());
    const params = { name: "tracker", repoRoots: [app], used: false };
    await expect(service.handle("mcp.setUsedIn", params, { remote: true, hostLocalResources: true })).rejects.toThrow("on this device");
    await expect(service.handle("mcp.usedIn", { repoRoots: [app] }, { remote: true, hostLocalResources: true })).rejects.toThrow("on this device");
    await expect(service.handle("mcp.setUsedIn", params, { hostLocalResources: true })).resolves.toEqual({ ok: true });
    await expect(service.handle("mcp.usedIn", { repoRoots: [app] }, { hostLocalResources: true })).resolves.toEqual({
      available: true,
      repositories: [{ repoRoot: app, off: ["tracker"] }],
      newRepositoriesOff: [],
    });
    await expect(service.handle("mcp.setUsedIn", { name: "tracker", newRepositories: false, repoRoots: [] }, { hostLocalResources: true }))
      .resolves.toEqual({ ok: true });
    await expect(service.handle("mcp.setUsedIn", { name: "tracker", newRepositories: false, used: true }, { hostLocalResources: true }))
      .rejects.toThrow();
  });
});

describe("removed servers past the restore window (D50)", () => {
  const removedDaysAgo = (id: string, days: number) =>
    openZerosDb().prepare(`UPDATE mcp_servers SET deleted_at = datetime('now', ?) WHERE id = ?`).run(`-${days} days`, id);
  const accountKeys = (id: string) => listMcpAccounts(id).map((account) => mcpAccountKey(account.id));

  async function removeBoth() {
    const notes = { credential_id: MINTED_ID, name: "notes", transport: "stdio", command: "notes-mcp", env: { NOTES_TOKEN: SECRET } };
    await saveMcpServer({ layer: "user", previous: null, server: notes, secrets: { env: { NOTES_TOKEN: NEW_VALUE } } }, writers());
    const keys = { files: accountKeys(FILES_ID), notes: accountKeys(MINTED_ID) };
    await deleteMcpServer({ layer: "user", previous: entry("files") }, writers());
    await deleteMcpServer({ layer: "user", previous: entry("notes") }, writers());
    removedDaysAgo(FILES_ID, 31);
    removedDaysAgo(MINTED_ID, 29);
    return keys;
  }

  it("deletes a server removed 31 days ago with its saved keys, and keeps one removed 29 days ago restorable", async () => {
    const keys = await removeBoth();
    expect(keys.files).toHaveLength(1);
    persisted = [];

    expect(await purgeExpiredMcpServers(store())).toEqual([FILES_ID]);

    expect(getMcpServer(FILES_ID, { includeDeleted: true })).toBeNull();
    expect(listMcpAccounts(FILES_ID)).toEqual([]);
    expect(vault.readEntry(keys.files[0]!)).toBeUndefined();
    // The vault without its keys was stored durably before the row went.
    expect(persisted).toHaveLength(1);
    expect(Object.keys(persisted[0]!)).not.toContain(keys.files[0]);
    expect(Object.keys(persisted[0]!)).toContain(keys.notes[0]);
    await expect(restoreStoredMcpServer({ id: FILES_ID }, store())).rejects.toThrow("can’t be restored");

    expect(vault.readEntry(keys.notes[0]!)?.env).toEqual({ NOTES_TOKEN: NEW_VALUE });
    await restoreStoredMcpServer({ id: MINTED_ID }, store());
    expect(getMcpServer(MINTED_ID)?.name).toBe("notes");
    expect(resolveMcpServers().servers.map((server) => server.name).sort()).toEqual(["notes", "tracker"]);
    expect(await purgeExpiredMcpServers(store())).toEqual([]);
  });

  it("deletes a repository's removed server the same way", async () => {
    const server = { name: "search", transport: "http", url: "https://repo.example.test/search", auth: "header", header_name: "X-Fake", headers: { "X-Fake": SECRET } };
    await saveMcpServer({ layer: "repo-local", repoRoot: app, previous: null, server, secrets: { headers: { "X-Fake": NEW_VALUE } } }, writers());
    const row = listMcpServers().find((r) => r.repoId !== null)!;
    const [key] = accountKeys(row.id);
    await deleteMcpServer({ layer: "repo-local", repoRoot: app, previous: { ...server, credential_id: row.id } }, writers());
    removedDaysAgo(row.id, 31);
    expect(await purgeExpiredMcpServers(store())).toEqual([row.id]);
    expect(getMcpServer(row.id, { includeDeleted: true })).toBeNull();
    expect(vault.readEntry(key!)).toBeUndefined();
  });

  it("changes nothing when the vault can't be stored, so the next start tries again", async () => {
    const keys = await removeBoth();
    await expect(purgeExpiredMcpServers(store({ persist: async () => Promise.reject(new Error("refused")) }))).rejects.toThrow("refused");
    expect(getMcpServer(FILES_ID, { includeDeleted: true })?.deletedAt).not.toBeNull();
    expect(vault.readEntry(keys.files[0]!)?.env).toMatchObject({ FILES_TOKEN: FILES_VALUE });
    expect(await purgeExpiredMcpServers(store())).toEqual([FILES_ID]);
  });

  it("never touches servers that are still in use", async () => {
    const [key] = accountKeys(FILES_ID);
    openZerosDb().prepare(`UPDATE mcp_servers SET created_at = datetime('now', '-90 days')`).run();
    expect(await purgeExpiredMcpServers(store())).toEqual([]);
    expect(listMcpServers().map((row) => row.name).sort()).toEqual(["files", "tracker"]);
    expect(vault.readEntry(key!)).toBeDefined();
    expect(persisted).toEqual([]);
  });
});

describe("the editor's credential id with the local store active", () => {
  const savedEntry = (result: { doc: unknown; savedId?: string }) =>
    ((result.doc as { mcp: { servers: Array<Record<string, unknown>> } }).mcp.servers).find((s) => s.credential_id === result.savedId)!;

  it("gives every stored server its row id, so an imported server without an account saves twice from one editor", async () => {
    const trackerId = listMcpServers().find((row) => row.name === "tracker")!.id;
    const tracker = entry("tracker");
    expect(tracker.credential_id).toBe(trackerId);
    const first = await saveMcpServer({ layer: "user", previous: tracker, server: { ...tracker, enabled: false } }, writers());
    expect(first.savedId).toBe(trackerId);
    const saved = savedEntry(first);
    expect(saved).toMatchObject({ credential_id: trackerId, enabled: false });
    // The same editor saves again with what the first save returned: no false conflict.
    const second = await saveMcpServer({ layer: "user", previous: saved, server: { ...saved, enabled: true } }, writers());
    expect(second.savedId).toBe(trackerId);
    expect(getMcpServer(trackerId)?.enabled).toBe(true);
  });

  it("reports the id it kept when a legacy Keychain server is saved under a newly minted id", async () => {
    const legacy = insertMcpServer({ name: "legacy", transport: "stdio", command: "legacy-mcp", env: { LEGACY_TOKEN: SECRET }, repoId: null, source: "imported:user" });
    const previous = entry("legacy");
    // No credential_id: the editor still moves the Keychain value into the vault on this save.
    expect(previous.credential_id).toBeUndefined();
    const first = await saveMcpServer(
      { layer: "user", previous, server: { ...previous, credential_id: MINTED_ID }, secrets: { env: { LEGACY_TOKEN: NEW_VALUE } } },
      writers(),
    );
    expect(first.savedId).toBe(legacy.id);
    expect(getMcpServer(MINTED_ID, { includeDeleted: true })).toBeNull();
    const saved = savedEntry(first);
    expect(saved).toMatchObject({ credential_id: legacy.id, name: "legacy" });
    await saveMcpServer({ layer: "user", previous: saved, server: { ...saved, args: ["--quiet"] } }, writers());
    expect(getMcpServer(legacy.id)?.args).toEqual(["--quiet"]);
  });

  it("reports the replacement id when a minted id belongs to a removed server", async () => {
    await deleteMcpServer({ layer: "user", previous: entry("files") }, writers());
    const server = { credential_id: FILES_ID, name: "fresh", transport: "http", url: "https://fresh.example.test/mcp" };
    const first = await saveMcpServer({ layer: "user", previous: null, server }, writers());
    expect(first.savedId).not.toBe(FILES_ID);
    const saved = savedEntry(first);
    expect(saved).toEqual({ ...server, credential_id: first.savedId, tool_permissions: { v: 1 } });
    await saveMcpServer({ layer: "user", previous: saved, server: { ...saved, enabled: false } }, writers());
    expect(getMcpServer(first.savedId!)?.enabled).toBe(false);
    // The removed server is still restorable.
    expect(getMcpServer(FILES_ID, { includeDeleted: true })?.deletedAt).not.toBeNull();
  });
});

describe("restore limits with the local store active", () => {
  it("refuses to restore into a scope that already holds 128 servers", async () => {
    await deleteMcpServer({ layer: "user", previous: entry("files") }, writers());
    for (let n = listMcpServers().filter((row) => row.repoId === null).length; n < 128; n += 1) {
      insertMcpServer({ name: `filler-${n}`, transport: "stdio", command: "filler", repoId: null, source: "added" });
    }
    await expect(restoreStoredMcpServer({ id: FILES_ID, name: "files-back" }, store())).rejects.toThrow("Use up to 128 MCP servers");
    expect(getMcpServer(FILES_ID)).toBeNull();
    expect(reloads).toEqual([{ credentials: true }]);
  });
});

describe("raw settings edits with the local store active", () => {
  const local = { hostLocalResources: true };

  it("marks the layer's file as no longer the MCP source and refuses raw or patch edits to its MCP servers", async () => {
    const service = new WorkspaceService(root);
    const read = await service.handle("settings.read", { layer: "user" }, local) as { text?: string; mcpServersInLocalStore?: boolean };
    // The layer lives in zeros.db; the file is not its raw text any more.
    expect(read.text).toBeUndefined();
    expect(read.mcpServersInLocalStore).toBe(true);

    // Unrelated edits carry the file's MCP tables through unchanged, into zeros.db; the file is left alone.
    await service.handle("settings.writeRaw", { layer: "user", text: `${USER_TOML}\n[git]\nbranch_prefix = "develop"\n` }, local);
    expect(userToml()).toBe(USER_TOML);
    expect(opSettingsRead("user").doc.git).toEqual({ branch_prefix: "develop" });

    const without = USER_TOML.slice(0, USER_TOML.indexOf("[[mcp.servers]]\nname = \"files\""));
    await expect(service.handle("settings.writeRaw", { layer: "user", text: without }, local))
      .rejects.toMatchObject({ code: "MCP_SETTINGS_MOVING" });
    await expect(service.handle("settings.write", { layer: "user", patch: { mcp: { servers: [] } } }, local))
      .rejects.toMatchObject({ code: "MCP_SETTINGS_MOVING" });
    expect(userToml()).toContain('name = "files"');
    expect(listMcpServers().map((row) => row.name).sort()).toEqual(["files", "tracker"]);
  });
});

function existsInRepo(): boolean {
  try {
    statSync(path.join(app, ".zeros", "settings.local.toml"));
    return true;
  } catch {
    return false;
  }
}

describe("This computer MCP saves with the switch off", () => {
  it("writes the settings file exactly as before and never touches zeros.db or the store hooks", async () => {
    openZerosDb().prepare("DELETE FROM settings WHERE key = ?").run(MCP_LOCAL_STORE_FLAG);
    setFlag(MCP_LOCAL_STORE_FLAG, "0");
    const rowsBefore = listMcpServers({ includeDeleted: true });
    const locked = vi.spyOn(vault, "exclusive");
    const server = { name: "plain", transport: "http", url: "https://plain.example.test/mcp" };
    const result = await saveMcpServer({ layer: "user", previous: null, server }, writers());
    expect(locked).not.toHaveBeenCalled();
    expect(userToml()).toContain("plain.example.test");
    expect((result.doc.mcp as { servers: Array<{ name: string }> }).servers.map((s) => s.name)).toEqual(["tracker", "files", "plain"]);
    const read = opSettingsRead("user");
    expect(withStoredMcpServers(read, undefined)).toBe(read);
    expect(read).not.toHaveProperty("mcpServersAddedAt");
    await deleteMcpServer({ layer: "user", previous: server }, writers());
    expect(userToml()).not.toContain("plain.example.test");
    expect(listMcpServers({ includeDeleted: true })).toEqual(rowsBefore);
    expect(reloads).toEqual([]);
    expect(persisted).toEqual([]);
  });

  it("adds a new server without Ask rules instead of failing, since only the store can keep them", async () => {
    openZerosDb().prepare("DELETE FROM settings WHERE key = ?").run(MCP_LOCAL_STORE_FLAG);
    setFlag(MCP_LOCAL_STORE_FLAG, "0");
    const server = { name: "fresh", transport: "http", url: "https://fresh.example.test/mcp" };
    await saveMcpServer({ layer: "user", previous: null, server, toolPermissions: { v: 1, defaults: { changes: "ask" } } }, writers());
    expect(userToml()).toContain("fresh.example.test");
    expect(userToml()).not.toContain("tool_permissions");
  });
});

describe("moving a This computer server to Zeros with the local store active", () => {
  const ORG = "c7cfd908-52ac-49c1-b559-484388f8ff22";
  const CLOUD_ID = "2cbe0ff4-037d-4bb8-8989-68c0a8333ac0";
  const cloud = (overrides: Partial<McpCloudUpload> = {}) => {
    const calls = { save: [] as Parameters<McpCloudUpload["save"]>[0][], remove: [] as Parameters<McpCloudUpload["remove"]>[0][] };
    const upload: McpCloudUpload = {
      save: async (input) => { calls.save.push(input); return { id: input.serverId, revision: 1 }; },
      remove: async (input) => { calls.remove.push(input); },
      ...overrides,
    };
    return { calls, upload };
  };

  it("uploads the definition with its vault values, then soft-deletes it here so Undo stays possible", async () => {
    const { calls, upload } = cloud();
    const [account] = listMcpAccounts(FILES_ID);
    const result = await moveStoredMcpServerToCloud({ previous: entry("files"), organizationId: ORG, serverId: CLOUD_ID }, store({ cloud: upload }));
    expect(calls.save).toEqual([{
      organizationId: ORG, serverId: CLOUD_ID,
      config: { name: "files", transport: "stdio", command: "npx", args: ["-y", "files-server"], env: { FILES_TOKEN: SECRET, LOG_LEVEL: SECRET } },
      secrets: { env: { FILES_TOKEN: FILES_VALUE, LOG_LEVEL: "info" } },
    }]);
    expect(result).toMatchObject({ removedId: FILES_ID, extension: { id: CLOUD_ID, revision: 1 }, mcpServersInLocalStore: true });
    expect(getMcpServer(FILES_ID)).toBeNull();
    expect(getMcpServer(FILES_ID, { includeDeleted: true })?.deletedAt).not.toBeNull();
    expect(vault.readEntry(mcpAccountKey(account!.id))?.env).toEqual({ FILES_TOKEN: FILES_VALUE, LOG_LEVEL: "info" });
    expect(calls.remove).toEqual([]);
    expect(reloads).toEqual([{ credentials: true }]);
  });

  it("uploads under a new name when Myself has one by its name (D29)", async () => {
    const { calls, upload } = cloud();
    await moveStoredMcpServerToCloud({ previous: entry("files"), organizationId: ORG, serverId: CLOUD_ID, name: " files-local " }, store({ cloud: upload }));
    expect(calls.save[0]!.config).toMatchObject({ name: "files-local", command: "npx" });
    expect(getMcpServer(FILES_ID)).toBeNull();
    for (const name of ["", "zeros-gateway", "a\u0007b", "x".repeat(129)]) {
      expect(() => mcpMoveToCloudInputSchema.parse({ previous: entry("files"), organizationId: ORG, serverId: CLOUD_ID, name })).toThrow();
    }
  });

  it("carries header values and tools set to Off", async () => {
    const server = { name: "search", transport: "http", url: "https://search.example.test/mcp", auth: "header", header_name: "X-Fake", headers: { "X-Fake": SECRET }, disabled_tools: ["drop"] };
    await saveMcpServer({ layer: "user", previous: null, server, secrets: { headers: { "X-Fake": NEW_VALUE } } }, writers());
    const { calls, upload } = cloud();
    await moveStoredMcpServerToCloud({ previous: entry("search"), organizationId: ORG, serverId: CLOUD_ID }, store({ cloud: upload }));
    expect(calls.save[0]).toMatchObject({
      config: { name: "search", url: "https://search.example.test/mcp", auth: "header", header_name: "X-Fake", headers: { "X-Fake": SECRET }, disabled_tools: ["drop"] },
      secrets: { headers: { "X-Fake": NEW_VALUE } },
    });
    expect(calls.save[0]!.config).not.toHaveProperty("credential_id");
  });

  it("leaves the server here when the upload fails", async () => {
    const { calls, upload } = cloud({ save: async () => { throw new Error("You already have a server with this name in Zeros."); } });
    await expect(moveStoredMcpServerToCloud({ previous: entry("files"), organizationId: ORG, serverId: CLOUD_ID }, store({ cloud: upload })))
      .rejects.toThrow("already have a server with this name");
    expect(getMcpServer(FILES_ID)).not.toBeNull();
    expect(calls.remove).toEqual([]);
    expect(reloads).toEqual([]);
  });

  it("takes the Zeros copy back out when the server here changed during the upload", async () => {
    const previous = entry("files");
    const { calls, upload } = cloud({
      save: async (input) => {
        const row = getMcpServer(FILES_ID)!;
        updateMcpServer(row.id, row.version, { enabled: false });
        return { id: input.serverId, revision: 3 };
      },
    });
    await expect(moveStoredMcpServerToCloud({ previous, organizationId: ORG, serverId: CLOUD_ID }, store({ cloud: upload })))
      .rejects.toMatchObject({ code: "MCP_SERVER_CHANGED" });
    expect(calls.remove).toEqual([{ organizationId: ORG, serverId: CLOUD_ID, expectedRevision: 3 }]);
    expect(getMcpServer(FILES_ID)).not.toBeNull();
  });

  it("takes the Zeros copy back out when only a secret here changed during the upload", async () => {
    const previous = entry("files");
    const { calls, upload } = cloud({
      save: async (input) => {
        await saveMcpServer({ layer: "user", previous: entry("files"), server: entry("files"), secrets: { env: { FILES_TOKEN: NEW_VALUE } } }, writers());
        return { id: input.serverId, revision: 2 };
      },
    });
    await expect(moveStoredMcpServerToCloud({ previous, organizationId: ORG, serverId: CLOUD_ID }, store({ cloud: upload })))
      .rejects.toMatchObject({ code: "MCP_SERVER_CHANGED" });
    expect(calls.remove).toEqual([{ organizationId: ORG, serverId: CLOUD_ID, expectedRevision: 2 }]);
    expect(getMcpServer(FILES_ID)).not.toBeNull();
  });

  it("keeps the Zeros copy once the server here is removed, even if the reload after it fails", async () => {
    const { calls, upload } = cloud();
    await expect(moveStoredMcpServerToCloud({ previous: entry("files"), organizationId: ORG, serverId: CLOUD_ID },
      store({ cloud: upload, afterWrite: () => { throw new Error("reload failed"); } }))).rejects.toThrow("reload failed");
    expect(getMcpServer(FILES_ID)).toBeNull();
    expect(calls.remove).toEqual([]);
  });

  it("says both copies remain when the Zeros copy can’t be taken back out", async () => {
    const previous = entry("files");
    const { upload } = cloud({
      save: async (input) => {
        const row = getMcpServer(FILES_ID)!;
        updateMcpServer(row.id, row.version, { enabled: false });
        return { id: input.serverId, revision: 1 };
      },
      remove: async () => { throw new Error("offline"); },
    });
    await expect(moveStoredMcpServerToCloud({ previous, organizationId: ORG, serverId: CLOUD_ID }, store({ cloud: upload })))
      .rejects.toThrow("now in Zeros and still on this computer");
  });

  it("moves group defaults to Zeros now that it enforces them", () => {
    const row = insertMcpServer({ name: "rules-tracker", transport: "http", url: "https://tracker.example.test/mcp", auth: "none", source: "added",
      toolPermissions: { defaults: { write: "ask" }, tools: { drop: "off", list: "allow" } } });
    expect(mcpCloudMaterial(row, undefined).config).toMatchObject({ disabled_tools: ["drop"],
      tool_permissions: { v: 1, defaults: { changes: "ask" }, tools: { drop: "off", list: "allow" } } });
  });

  it("refuses tool rules on a command server, which would stop it running here, and a missing secret value, before uploading", async () => {
    const row = getMcpServer(FILES_ID)!;
    updateMcpServer(row.id, row.version, { toolPermissions: { tools: { write_file: "off" } } });
    const { calls, upload } = cloud();
    await expect(moveStoredMcpServerToCloud({ previous: entry("files"), organizationId: ORG, serverId: CLOUD_ID }, store({ cloud: upload })))
      .rejects.toThrow("tool permissions can’t move");
    vault.replaceEntry(mcpAccountKey(listMcpAccounts(FILES_ID)[0]!.id), {});
    const fresh = getMcpServer(FILES_ID)!;
    updateMcpServer(fresh.id, fresh.version, { toolPermissions: {} });
    await expect(moveStoredMcpServerToCloud({ previous: entry("files"), organizationId: ORG, serverId: CLOUD_ID }, store({ cloud: upload })))
      .rejects.toThrow("Enter a value for FILES_TOKEN");
    expect(calls.save).toEqual([]);
  });

  it.each([
    ["a command that is a file on this Mac", { command: "/usr/local/bin/files-server" }, "command is a file on this Mac"],
    ["a relative command", { command: "./files-server" }, "command is a file on this Mac"],
    ["a working folder", { cwd: "/Users/me/files" }, "working folder is on this Mac"],
  ])("refuses %s before uploading, so a stale view can't move it (D77)", async (_case, change, message) => {
    const row = getMcpServer(FILES_ID)!;
    updateMcpServer(row.id, row.version, change);
    const { calls, upload } = cloud();
    await expect(moveStoredMcpServerToCloud({ previous: entry("files"), organizationId: ORG, serverId: CLOUD_ID }, store({ cloud: upload })))
      .rejects.toThrow(message);
    expect(calls.save).toEqual([]);
    expect(getMcpServer(FILES_ID)).not.toBeNull();
    expect(reloads).toEqual([]);
  });

  it("keeps mcp.moveToCloud on this device", async () => {
    const service = new WorkspaceService(root);
    const { upload } = cloud();
    service.setMcpLocalStore(store({ cloud: upload }));
    const params = { previous: entry("files"), organizationId: ORG, serverId: CLOUD_ID };
    await expect(service.handle("mcp.moveToCloud", params, { remote: true, hostLocalResources: true })).rejects.toThrow("on this device");
    await expect(service.handle("mcp.moveToCloud", params, { hostLocalResources: true })).resolves.toMatchObject({ removedId: FILES_ID });
  });
});

describe("moving a Myself server to This computer with the local store active", () => {
  const ORG = "c7cfd908-52ac-49c1-b559-484388f8ff22";
  const CLOUD_ID = "2cbe0ff4-037d-4bb8-8989-68c0a8333ac0";
  const URL_ = "https://wiki.example.test/mcp";

  /** The Myself row Customize lists once the control plane has stored `config`: like its `mergeMcpSecrets`, it seals
   *  every env and header value and answers only their names. */
  const myself = (config: Record<string, unknown>) => {
    const seal = (values: unknown) => Object.fromEntries(Object.keys(values ?? {}).map((name) => [name, SECRET]));
    const env = config.env ? seal(config.env) : undefined;
    const headers = config.headers ? seal(config.headers) : undefined;
    const extension: CloudMcpExtension = {
      id: CLOUD_ID, kind: "mcp", owner: "user", repository: null, revision: 1, config: { ...config, ...(env ? { env } : {}), ...(headers ? { headers } : {}) },
      secrets: { env: Object.keys(env ?? {}), headers: Object.keys(headers ?? {}), oauthClientSecret: false },
      canEdit: true, updatedAt: "2026-01-01T00:00:00.000Z",
    };
    return cloudRows([extension], { editable: true })[0]!;
  };

  /** The headers the gateway sends for a resolved backend, composed as its transport composes them. */
  const sentHeaders = (name: string) => {
    const backend = resolveMcpServers().gatewayBackends.find((b) => b.name === name)!;
    expect(backend).toBeDefined();
    const headers: Record<string, string> = { ...backend.headers };
    for (const header of [...(backend.sealedHeaders ?? []), ...(backend.headerNames ?? [backend.headerName ?? "Authorization"])]) headers[header] = SECRET;
    return mcpResourceHeaders({ env: backend.variables, headers }, vault.readEntry(backend.credentialKey!));
  };

  it("sends the plain headers typed again for a server without its own sign-in", async () => {
    const row = myself({ name: "wiki", transport: "http", url: URL_, headers: { "X-Team": "acme", "X-Mode": "fast" } });
    expect(row.server.headers).toEqual({ "X-Team": SECRET, "X-Mode": SECRET });
    const { server, secrets } = localServerFromCloud(row, { headers: { "X-Team": "acme", "X-Mode": "fast" } });
    expect(server).toMatchObject({ auth: "header", header_names: ["X-Team", "X-Mode"] });
    await saveMcpServer({ layer: "user", previous: null, server, secrets }, writers());

    expect(resolveMcpServers().servers.map((s) => s.name)).not.toContain("wiki");
    expect(sentHeaders("wiki")).toEqual({ "X-Team": "acme", "X-Mode": "fast" });
  });

  it("keeps a plain header through This computer → Myself → This computer", async () => {
    const server = { name: "wiki", transport: "http", url: URL_, headers: { "X-Team": "acme" } };
    await saveMcpServer({ layer: "user", previous: null, server, secrets: {} }, writers());
    expect(resolveMcpServers().servers.find((s) => s.name === "wiki")).toMatchObject({ headers: { "X-Team": "acme" } });

    const calls: Parameters<McpCloudUpload["save"]>[0][] = [];
    const upload: McpCloudUpload = { save: async (input) => { calls.push(input); return { id: input.serverId, revision: 1 }; }, remove: async () => {} };
    await moveStoredMcpServerToCloud({ previous: entry("wiki"), organizationId: ORG, serverId: CLOUD_ID }, store({ cloud: upload }));
    expect(resolveMcpServers().servers.map((s) => s.name)).not.toContain("wiki");

    expect(calls[0]).toMatchObject({ config: { headers: { "X-Team": "acme" } }, secrets: {} });
    const row = myself(calls[0]!.config);
    const back = localServerFromCloud(row, { headers: { "X-Team": "acme" } });
    await saveMcpServer({ layer: "user", previous: null, server: back.server, secrets: back.secrets }, writers());
    expect(sentHeaders("wiki")).toEqual({ "X-Team": "acme" });
  });
});

describe("a This computer server's accounts with the local store active (Cust-MCP-Accounts)", () => {
  const DOCS = { name: "docs", transport: "http", url: "https://docs.example.test/mcp", auth: "oauth" };
  const TOKENS = { access_token: "fake-access", token_type: "bearer" };
  const CLIENT = { client_id: "fake-client", redirect_uris: ["http://127.0.0.1/callback"] };

  async function docs(): Promise<{ id: string; fallback: string }> {
    const result = await saveMcpServer({ layer: "user", previous: null, server: DOCS }, writers());
    const id = result.savedId!;
    const [account] = listMcpAccounts(id);
    vault.replaceEntry(mcpAccountKey(account!.id), { oauthConfig: "kept", tokens: TOKENS, client: CLIENT });
    persisted = [];
    reloads = [];
    return { id, fallback: account!.id };
  }
  const backend = async (repoRoot?: string) =>
    (repoRoot ? await resolveMcpServersForRepo(repoRoot) : resolveMcpServers()).gatewayBackends.find((b) => b.name === "docs")?.credentialKey;

  it("lists the Default account as signed in while its vault entry holds a token, with this computer's repositories", async () => {
    const { id, fallback } = await docs();
    const listed = await listStoredMcpAccounts({ id }, store());
    expect(listed.accounts).toEqual([{ id: fallback, label: null, identity: null, isDefault: true, status: "connected" }]);
    expect(listed.accountRepositories).toEqual([]);
    expect(listed.repositories).toEqual([{ value: projectIdForRoot(app), label: "app" }]);
  });

  it("adds a second account with the server's keys but never the Default's sign-in", async () => {
    const { id, fallback } = await docs();
    const added = await changeStoredMcpAccount({ action: "add", id, label: "Work" }, store());
    const second = added.accountId!;
    expect(added.accounts.map((a) => [a.id, a.label, a.isDefault, a.status])).toEqual([[fallback, null, true, "connected"], [second, "Work", false, "needs-auth"]]);
    expect(vault.readEntry(mcpAccountKey(second))).toEqual({ oauthConfig: "kept" });
    expect(persisted.at(-1)?.[mcpAccountKey(second)]).toEqual({ oauthConfig: "kept" });
    expect(vault.readEntry(mcpAccountKey(fallback))?.tokens).toEqual(TOKENS);
    expect(reloads).toEqual([{ credentials: true }]);
    // The running server keeps its Default.
    expect(await backend()).toBe(mcpAccountKey(fallback));
  });

  it("renames, makes another account the Default and points a repository at one account", async () => {
    const { id, fallback } = await docs();
    const second = (await changeStoredMcpAccount({ action: "add", id }, store())).accountId!;
    await changeStoredMcpAccount({ action: "rename", id, accountId: second, label: "  Personal " }, store());
    expect(listMcpAccounts(id).find((a) => a.id === second)?.label).toBe("Personal");

    const repoId = projectIdForRoot(app);
    const chosen = await changeStoredMcpAccount({ action: "repository", id, accountId: second, repoId, use: true }, store());
    expect(chosen.accountRepositories).toEqual([{ repository: repoId, accountId: second }]);
    expect(await backend(app)).toBe(mcpAccountKey(second));
    expect(await backend()).toBe(mcpAccountKey(fallback));
    // Clearing returns the repository to the Default; clearing another account's choice changes nothing.
    await changeStoredMcpAccount({ action: "repository", id, accountId: fallback, repoId, use: false }, store());
    expect(await backend(app)).toBe(mcpAccountKey(second));
    await changeStoredMcpAccount({ action: "repository", id, accountId: second, repoId, use: false }, store());
    expect(await backend(app)).toBe(mcpAccountKey(fallback));

    const made = await changeStoredMcpAccount({ action: "makeDefault", id, accountId: second }, store());
    expect(made.accounts[0]).toMatchObject({ id: second, isDefault: true });
    expect(await backend()).toBe(mcpAccountKey(second));
  });

  it("refuses removing the only account, removes another with its vault entry, and signs one out keeping its keys", async () => {
    const { id, fallback } = await docs();
    await expect(changeStoredMcpAccount({ action: "remove", id, accountId: fallback }, store()))
      .rejects.toMatchObject({ code: "MCP_ACCOUNT_ONLY", message: MCP_ACCOUNT_ONLY_MESSAGE });
    expect(listMcpAccounts(id)).toHaveLength(1);

    const second = (await changeStoredMcpAccount({ action: "add", id }, store())).accountId!;
    await changeStoredMcpAccount({ action: "makeDefault", id, accountId: second }, store());
    const removed = await changeStoredMcpAccount({ action: "remove", id, accountId: fallback }, store());
    expect(removed.accounts.map((a) => a.id)).toEqual([second]);
    expect(vault.readEntry(mcpAccountKey(fallback))).toBeUndefined();
    expect(persisted.at(-1)?.[mcpAccountKey(fallback)]).toBeUndefined();

    vault.replaceEntry(mcpAccountKey(second), { oauthConfig: "kept", tokens: TOKENS, client: CLIENT });
    const out = await changeStoredMcpAccount({ action: "signOut", id, accountId: second }, store());
    expect(out.accounts).toEqual([expect.objectContaining({ id: second, isDefault: true, status: "needs-auth" })]);
    expect(vault.readEntry(mcpAccountKey(second))).toEqual({ oauthConfig: "kept" });
  });

  it("answers an account's sign-in key with its server's accounts, and refuses one that is gone", async () => {
    const { id, fallback } = await docs();
    const second = (await changeStoredMcpAccount({ action: "add", id }, store())).accountId!;
    const signIn = mcpAccountSignIn(second);
    expect(signIn.credentialKey).toBe(mcpAccountKey(second));
    expect([...signIn.siblings].sort()).toEqual([mcpAccountKey(fallback), mcpAccountKey(second)].sort());
    await changeStoredMcpAccount({ action: "remove", id, accountId: second }, store());
    expect(() => mcpAccountSignIn(second)).toThrow(MCP_SERVER_CHANGED_MESSAGE);
  });

  it("refuses accounts on a server that doesn't sign in, and on a changed account", async () => {
    const { id } = await docs();
    await expect(listStoredMcpAccounts({ id: FILES_ID }, store())).rejects.toThrow("does not use sign-in accounts");
    await expect(changeStoredMcpAccount({ action: "makeDefault", id, accountId: MINTED_ID }, store()))
      .rejects.toMatchObject({ code: "MCP_SERVER_CHANGED" });
  });

  it("seals a saved secret into every account's vault entry, keeping each one's sign-in", async () => {
    const server = { ...DOCS, headers: { "X-Fake": SECRET } };
    const result = await saveMcpServer({ layer: "user", previous: null, server, secrets: { headers: { "X-Fake": FILES_VALUE } } }, writers());
    const id = result.savedId!;
    const second = (await changeStoredMcpAccount({ action: "add", id }, store())).accountId!;
    const [first] = listMcpAccounts(id);
    vault.replaceEntry(mcpAccountKey(second), { ...vault.readEntry(mcpAccountKey(second)), tokens: TOKENS });
    expect(vault.readEntry(mcpAccountKey(second))?.headers).toEqual({ "X-Fake": FILES_VALUE });

    const saved = entry("docs");
    await saveMcpServer({ layer: "user", previous: saved, server: saved, secrets: { headers: { "X-Fake": NEW_VALUE } } }, writers());
    expect(vault.readEntry(mcpAccountKey(first!.id))?.headers).toEqual({ "X-Fake": NEW_VALUE });
    expect(vault.readEntry(mcpAccountKey(second))).toMatchObject({ headers: { "X-Fake": NEW_VALUE }, tokens: TOKENS });
  });
});

describe("a This computer server's last connection check (zeros.db)", () => {
  const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
  const NEEDS_SIGN_IN = { status: "needs-auth" as const, stages: [
    { stage: "validation" as const, status: "passed" as const }, { stage: "transport" as const, status: "passed" as const },
    { stage: "initialize" as const, status: "needs-auth" as const }] };
  const lastChecks = (repoRoot?: string) => withStoredMcpServers(opSettingsRead(repoRoot ? "repo-local" : "user", repoRoot), repoRoot).mcpServersLastCheck;

  it("keeps the saved server's last check beside the layer, so it reads the same after a restart", () => {
    expect(lastChecks()).toEqual({});
    expect(recordStoredMcpCheck(entry("tracker"), {}, undefined, NEEDS_SIGN_IN)).toBe(true);
    expect(lastChecks()).toEqual({ tracker: { status: "needs-auth", checkedAt: expect.stringMatching(AT) } });
    recordStoredMcpCheck(entry("tracker"), {}, undefined, { status: "failed", stages: [{ stage: "validation", status: "passed" }, { stage: "transport", status: "failed" }] });
    expect(lastChecks()).toEqual({ tracker: { status: "failed", failedStage: "transport", checkedAt: expect.stringMatching(AT) } });
    // The tool names stay in memory; the count is enough for the list.
    recordStoredMcpCheck(entry("tracker"), {}, undefined, { status: "connected", stages: [], toolCount: 2, tools: ["read", "write"] });
    expect(lastChecks()).toEqual({ tracker: { status: "connected", toolCount: 2, checkedAt: expect.stringMatching(AT) } });
  });

  it("records only a saved definition, checked with its saved secrets", () => {
    const tracker = entry("tracker");
    expect(recordStoredMcpCheck({ ...tracker, url: "https://other.example.test/tracker" }, {}, undefined, NEEDS_SIGN_IN)).toBe(false);
    expect(recordStoredMcpCheck({ ...tracker, auth: "oauth" }, {}, undefined, NEEDS_SIGN_IN)).toBe(false);
    expect(recordStoredMcpCheck({ name: "tracker", transport: "http", url: "https://user.example.test/tracker" }, {}, undefined, NEEDS_SIGN_IN)).toBe(false);
    expect(recordStoredMcpCheck(tracker, { headers: { "X-Fake": NEW_VALUE } }, undefined, NEEDS_SIGN_IN)).toBe(false);
    // Another repository's layer, or a command server (never checked), records nothing either.
    expect(recordStoredMcpCheck(tracker, {}, app, NEEDS_SIGN_IN)).toBe(false);
    expect(recordStoredMcpCheck(entry("files"), {}, undefined, NEEDS_SIGN_IN)).toBe(false);
    expect(lastChecks()).toEqual({});
  });

  it("forgets the check once the address or sign-in changes, and keeps it through other edits", async () => {
    recordStoredMcpCheck(entry("tracker"), {}, undefined, NEEDS_SIGN_IN);
    await saveMcpServer({ layer: "user", previous: entry("tracker"), server: { ...entry("tracker"), enabled: false } }, writers());
    expect(lastChecks()).toEqual({ tracker: expect.objectContaining({ status: "needs-auth" }) });
    // Sign in switches it to sign-in: the old answer no longer applies, now or if it switches back.
    const result = await saveMcpServer({ layer: "user", previous: entry("tracker"), server: { ...entry("tracker"), enabled: true, auth: "oauth" } }, writers());
    expect(result.mcpServersLastCheck).toEqual({});
    expect(lastChecks()).toEqual({});
    await saveMcpServer({ layer: "user", previous: entry("tracker"), server: { ...entry("tracker"), auth: undefined } }, writers());
    expect(lastChecks()).toEqual({});
  });

  it("keeps a repository server's check in that repository's layer", async () => {
    await saveMcpServer({ layer: "repo-local", repoRoot: app, previous: null, server: { name: "flora", transport: "http", url: "https://flora.example.test/mcp" } }, writers());
    const flora = (withStoredMcpServers(opSettingsRead("repo-local", app), app).doc.mcp as { servers: Array<Record<string, unknown>> }).servers[0]!;
    expect(recordStoredMcpCheck(flora, {}, undefined, NEEDS_SIGN_IN)).toBe(false);
    expect(recordStoredMcpCheck(flora, {}, app, NEEDS_SIGN_IN)).toBe(true);
    expect(lastChecks(app)).toEqual({ flora: { status: "needs-auth", checkedAt: expect.stringMatching(AT) } });
    expect(lastChecks()).toEqual({});
  });
});
