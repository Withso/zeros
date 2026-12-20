import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** A data folder where nothing can be removed or replaced: the pending copies there stay as they are. */
const fsHooks = vi.hoisted(() => ({ pendingFolderLocked: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const locked = (file: unknown) =>
    fsHooks.pendingFolderLocked && String(file).includes("settings-pending") && !String(file).includes(".tmp-");
  const deny = () => {
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  };
  return {
    ...actual,
    rmSync: (file: Parameters<typeof actual.rmSync>[0], options?: Parameters<typeof actual.rmSync>[1]) =>
      locked(file) ? deny() : actual.rmSync(file, options),
    renameSync: (from: Parameters<typeof actual.renameSync>[0], to: Parameters<typeof actual.renameSync>[1]) =>
      locked(to) || locked(from) ? deny() : actual.renameSync(from, to),
  };
});
import { openZerosDb, setZerosDbPathForTesting } from "../../db/database";
import { projectIdForRoot } from "../../db/projects";
import {
  importLocalSettingsAtBoot,
  patchLocalLayer,
  publishSettingsSnapshot,
  readLocalLayer,
  resetLocalSettingsLayersForTesting,
} from "../local-layers";
import {
  pendingSettingsFileCount,
  pendingSettingsFilePath,
  resetPendingSettingsFilesForTesting,
  setSettingsFileRenameForTesting,
} from "../files";
import { opSettingsRead, opSettingsResolve, opSettingsWrite } from "../ops";
import { readSettingsSnapshot, settingsSnapshotPath } from "../snapshot";
import { configureWorkspaceSettingsKeyLookup, readSettingsLayer, resetSettingsStoreForTesting, withSettingsTransaction } from "../store";
import { FILE_HELD_UNTIL_SCREEN, SETTINGS_REGISTRY, type StoredSettingsLayer } from "../registry";
import { workspaceSettingsPath } from "../personal-repo";
import { readDesignStyleBuildPreferences } from "../../design/style-builds";
import {
  backupWorkspaceSettings,
  deleteWorkspaceWithSettings,
  restoreWorkspaceSettings,
  workspaceSettingsBackupPath,
} from "../workspace-settings-backup";

let dir: string;
const saved = { settingsDir: process.env.ZEROS_USER_SETTINGS_DIR, dataDir: process.env.ZEROS_DATA_DIR };

function useDb(name: string): void {
  setZerosDbPathForTesting(path.join(dir, name, "zeros.db"));
  resetSettingsStoreForTesting();
  resetLocalSettingsLayersForTesting();
}

function settingsDir(name: string): string {
  const folder = path.join(dir, name);
  mkdirSync(folder, { recursive: true });
  process.env.ZEROS_USER_SETTINGS_DIR = folder;
  return folder;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

function repo(name: string, file?: string, remote?: string): string {
  const root = path.join(dir, name);
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q");
  if (remote) git(root, "remote", "add", "origin", remote);
  if (file !== undefined) writeOwnFile(root, file);
  return root;
}

function writeOwnFile(root: string, text: string): void {
  mkdirSync(path.join(root, ".zeros"), { recursive: true });
  writeFileSync(path.join(root, ".zeros", "settings.local.toml"), text);
}

/** The next launch: the per-process import memo is gone, zeros.db stays. */
function relaunch(): void {
  resetSettingsStoreForTesting();
  resetLocalSettingsLayersForTesting();
}

const setup = (root: string) => (opSettingsResolve(root).effective.scripts as { setup?: string } | undefined)?.setup;
const repoRows = () =>
  openZerosDb().prepare("SELECT repo_id, root_path, identity_key, key FROM repo_settings ORDER BY repo_id, key").all() as Array<{
    repo_id: string;
    root_path: string;
    identity_key: string | null;
    key: string;
  }>;
const WIDGETS = "git@github.com:acme/widgets.git";

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "zeros-local-layers-")));
  process.env.ZEROS_DATA_DIR = path.join(dir, "data");
  settingsDir("user");
  useDb("db");
});

afterEach(() => {
  setSettingsFileRenameForTesting(null);
  resetPendingSettingsFilesForTesting();
  vi.restoreAllMocks();
  setZerosDbPathForTesting(null);
  resetSettingsStoreForTesting();
  resetLocalSettingsLayersForTesting();
  for (const [key, value] of [
    ["ZEROS_USER_SETTINGS_DIR", saved.settingsDir],
    ["ZEROS_DATA_DIR", saved.dataDir],
  ] as const)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(dir, { recursive: true, force: true });
});

describe("repository settings belong to the folder and follow it when it moves (D54)", () => {
  it("keeps each clone's own settings and imports each clone's own file", () => {
    const first = repo("first", '[scripts]\nsetup = "first-setup"\n', WIDGETS);
    const second = repo("second", '[scripts]\nsetup = "second-setup"\n', "https://github.com/Acme/widgets.git");
    importLocalSettingsAtBoot();
    expect(setup(first)).toBe("first-setup");
    expect(setup(second)).toBe("second-setup");

    opSettingsWrite("repo-local", { scripts: { setup: "first-edit" } }, first);
    expect(setup(first)).toBe("first-edit");
    expect(setup(second)).toBe("second-setup");
    expect(new Set(repoRows().map((row) => row.identity_key))).toEqual(new Set(["github.com/acme/widgets"]));
  });

  it("gives a downloaded tree that claims another repository's remote nothing while the real clone exists", () => {
    const real = repo("real", undefined, WIDGETS);
    opSettingsWrite("repo-local", { scripts: { setup: "real-setup" }, git: { base_branch: "develop" } }, real);
    const downloaded = repo("Downloads/widgets", undefined, WIDGETS);
    relaunch();
    expect(setup(downloaded)).toBeUndefined();
    expect(opSettingsResolve(downloaded).effective.git).toMatchObject({ base_branch: "main" });
    expect(setup(real)).toBe("real-setup");
    expect(new Set(repoRows().map((row) => row.repo_id))).toEqual(new Set([projectIdForRoot(real), projectIdForRoot(downloaded)]));
  });

  it("keeps edits through a remote rename, a remote change and a removed remote without re-importing the file", () => {
    const root = repo("app", '[scripts]\nsetup = "from-file"\n', WIDGETS);
    expect(setup(root)).toBe("from-file");
    opSettingsWrite("repo-local", { scripts: { setup: "edited" } }, root);
    const identities = () => [...new Set(repoRows().map((row) => row.identity_key))];

    git(root, "remote", "rename", "origin", "upstream");
    relaunch();
    expect(setup(root)).toBe("edited");
    expect(identities()).toEqual(["github.com/acme/widgets"]);

    git(root, "remote", "set-url", "upstream", "git@github.com:acme/gadgets.git");
    relaunch();
    expect(setup(root)).toBe("edited");
    expect(identities()).toEqual(["github.com/acme/gadgets"]);

    git(root, "remote", "remove", "upstream");
    relaunch();
    expect(setup(root)).toBe("edited");
    expect(identities()).toEqual([null]);
    expect(new Set(repoRows().map((row) => row.repo_id))).toEqual(new Set([projectIdForRoot(root)]));
  });

  it("moves a renamed folder's settings and its This computer MCP servers to the new folder", () => {
    const before = repo("widgets", undefined, WIDGETS);
    opSettingsWrite("repo-local", { scripts: { setup: "make" } }, before);
    const oldId = projectIdForRoot(before);
    const db = openZerosDb();
    db.prepare("INSERT INTO mcp_servers (id, name, transport, command, repo_id, source) VALUES ('server-1', 'docs', 'stdio', 'docs-mcp', ?, 'added')").run(oldId);
    db.prepare("INSERT INTO mcp_servers (id, name, transport, url, source) VALUES ('server-2', 'tracker', 'http', 'https://tracker.example.test', 'added')").run();
    db.prepare("INSERT INTO mcp_server_repo_exclusions (server_id, repo_id) VALUES ('server-2', ?)").run(oldId);
    db.prepare("INSERT INTO mcp_accounts (id, server_id) VALUES ('account-1', 'server-2')").run();
    db.prepare("INSERT INTO mcp_account_repos (server_id, repo_id, account_id) VALUES ('server-2', ?, 'account-1')").run(oldId);

    const after = path.join(dir, "widgets-renamed");
    renameSync(before, after);
    relaunch();
    const resolved = opSettingsResolve(after);
    expect(resolved.effective.scripts).toMatchObject({ setup: "make" });
    expect(resolved.warnings.some((warning) => warning.includes(before))).toBe(true);
    const newId = projectIdForRoot(after);
    expect(new Set(repoRows().map((row) => row.repo_id))).toEqual(new Set([newId]));
    expect(repoRows().every((row) => row.root_path === after)).toBe(true);
    expect(db.prepare("SELECT repo_id FROM mcp_servers WHERE id = 'server-1'").get()).toEqual({ repo_id: newId });
    expect(db.prepare("SELECT repo_id FROM mcp_server_repo_exclusions").all()).toEqual([{ repo_id: newId }]);
    expect(db.prepare("SELECT repo_id FROM mcp_account_repos").all()).toEqual([{ repo_id: newId }]);
  });

  it("lets a moved folder's own file win over the settings it left behind", () => {
    const before = repo("site", undefined, WIDGETS);
    opSettingsWrite("repo-local", { scripts: { setup: "old-setup" } }, before);
    const after = path.join(dir, "site-moved");
    renameSync(before, after);
    writeOwnFile(after, '[scripts]\nsetup = "own-file"\n');
    relaunch();
    expect(setup(after)).toBe("own-file");
    expect(repoRows().filter((row) => row.repo_id === projectIdForRoot(before)).map((row) => row.key)).toContain("scripts_setup");
  });

  it("adopts nothing when two gone folders share the remote", () => {
    const gone = ["one", "two"].map((name) => repo(name, undefined, WIDGETS));
    for (const root of gone) opSettingsWrite("repo-local", { scripts: { setup: path.basename(root) } }, root);
    for (const root of gone) rmSync(root, { recursive: true, force: true });
    const fresh = repo("three", undefined, WIDGETS);
    relaunch();
    expect(setup(fresh)).toBeUndefined();
  });

  it("finds its settings again when a folder is renamed back after another name took them over", () => {
    const first = repo("roundtrip", undefined, WIDGETS);
    opSettingsWrite("repo-local", { scripts: { setup: "kept" } }, first);
    const second = path.join(dir, "roundtrip-renamed");
    renameSync(first, second);
    expect(setup(second)).toBe("kept");
    renameSync(second, first);
    expect(setup(first)).toBe("kept");
    expect(new Set(repoRows().map((row) => row.repo_id))).toEqual(new Set([projectIdForRoot(first)]));
  });

  it("adopts the settings a moved folder's unchanged imported file was saved over", () => {
    const before = repo("carried", '[scripts]\nsetup = "old"\n', WIDGETS);
    expect(setup(before)).toBe("old");
    opSettingsWrite("repo-local", { scripts: { setup: "new" } }, before);
    const after = path.join(dir, "carried-moved");
    renameSync(before, after);
    relaunch();
    expect(setup(after)).toBe("new");
    expect(new Set(repoRows().map((row) => row.repo_id))).toEqual(new Set([projectIdForRoot(after)]));
  });

  it("adopts them after a file save added only file bookkeeping ($schema) to the imported file", () => {
    const before = repo("bookkept", '[scripts]\nsetup = "old"\n', WIDGETS);
    expect(setup(before)).toBe("old");
    opSettingsWrite("repo-local", { scripts: { setup: "new" } }, before);
    // A literal env value stays in the file; that save writes $schema into it.
    opSettingsWrite("repo-local", { env: { LITERAL_VALUE: "1" } }, before);
    expect(readFileSync(path.join(before, ".zeros", "settings.local.toml"), "utf8")).toContain("$schema");
    const after = path.join(dir, "bookkept-moved");
    renameSync(before, after);
    relaunch();
    expect(setup(after)).toBe("new");
    expect(new Set(repoRows().map((row) => row.repo_id))).toEqual(new Set([projectIdForRoot(after)]));
  });

  it("shares the main checkout's settings with its worktrees", () => {
    const main = repo("main-checkout", undefined, WIDGETS);
    git(main, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "init");
    const worktree = path.join(dir, "feature-worktree");
    git(main, "worktree", "add", "-q", "-b", "feature", worktree);
    opSettingsWrite("repo-local", { scripts: { setup: "shared" } }, worktree);
    relaunch();
    expect(setup(main)).toBe("shared");
    expect(opSettingsResolve(worktree, main).effective.scripts).toMatchObject({ setup: "shared" });
    expect(new Set(repoRows().map((row) => row.repo_id))).toEqual(new Set([projectIdForRoot(main)]));
  });
});

describe("settings in zeros.db, the file part", () => {
  it("leaves the file unchanged when the database commit fails", () => {
    const root = repo("mcp-rollback", '[mcp]\n[[mcp.servers]]\nname = "docs"\ncommand = "docs-server"\n');
    const file = path.join(root, ".zeros", "settings.local.toml");
    const ref = { layer: "repo-local" as const, repoRoot: root };
    readLocalLayer(ref);
    const text = readFileSync(file, "utf8");
    expect(() =>
      withSettingsTransaction(() => {
        patchLocalLayer(ref, { scripts: { setup: "make" }, mcp: { servers: [{ name: "search", command: "search-server" }] } });
        throw new Error("commit failed");
      }),
    ).toThrow("commit failed");
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(readdirSync(path.join(root, ".zeros"))).toEqual(["settings.local.toml"]);
    expect(readSettingsLayer(ref).doc.scripts).toBeUndefined();

    patchLocalLayer(ref, { mcp: { servers: [{ name: "search", command: "search-server" }] } });
    expect(readFileSync(file, "utf8")).toContain("search-server");
  });
});

describe("settings in zeros.db, a file held open by another program", () => {
  const held = (code: string) => () => {
    throw Object.assign(new Error(`${code}: operation not permitted`), { code });
  };

  it("retries a busy rename and puts the file in place", () => {
    const root = repo("mcp-busy", '[mcp]\n[[mcp.servers]]\nname = "docs"\ncommand = "docs-server"\n');
    const file = path.join(root, ".zeros", "settings.local.toml");
    const ref = { layer: "repo-local" as const, repoRoot: root };
    readLocalLayer(ref);
    let failures = 2;
    setSettingsFileRenameForTesting((from, to) => {
      if (failures-- > 0) held("EBUSY")();
      renameSync(from, to);
    });
    patchLocalLayer(ref, { mcp: { servers: [{ name: "search", command: "search-server" }] } });
    expect(failures).toBe(-1);
    expect(readFileSync(file, "utf8")).toContain("search-server");
    expect(pendingSettingsFileCount()).toBe(0);
  });

  it("keeps a committed save when the file stays held, and writes the file on its next read", () => {
    const root = repo("mcp-held", '[mcp]\n[[mcp.servers]]\nname = "docs"\ncommand = "docs-server"\n');
    const file = path.join(root, ".zeros", "settings.local.toml");
    const ref = { layer: "repo-local" as const, repoRoot: root };
    readLocalLayer(ref);
    const before = readFileSync(file, "utf8");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setSettingsFileRenameForTesting(held("EPERM"));

    const saved = patchLocalLayer(ref, {
      scripts: { setup: "make" },
      env: { API_TOKEN: "literal-value" },
      mcp: { servers: [{ name: "search", command: "search-server" }] },
    });
    // zeros.db committed; the save reports what it saved rather than an error for half of it.
    expect(saved.scripts).toMatchObject({ setup: "make" });
    expect(readSettingsLayer(ref).doc.scripts).toMatchObject({ setup: "make" });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readdirSync(path.join(root, ".zeros"))).toEqual(["settings.local.toml"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("EPERM");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("literal-value");
    // Reads see the saved file values while the file is still held.
    expect(readLocalLayer(ref).doc.mcp).toEqual({ servers: [{ name: "search", command: "search-server" }] });
    expect(readFileSync(file, "utf8")).toBe(before);

    setSettingsFileRenameForTesting(null);
    expect(readLocalLayer(ref).doc.env).toMatchObject({ API_TOKEN: "literal-value" });
    expect(readFileSync(file, "utf8")).toContain("search-server");
    expect(readFileSync(file, "utf8")).toContain("literal-value");
    expect(pendingSettingsFileCount()).toBe(0);
  });

  it("keeps a held file's values in an owner-only pending copy that outlives a restart", () => {
    const root = repo("mcp-held-restart", '[mcp]\n[[mcp.servers]]\nname = "docs"\ncommand = "docs-server"\n');
    const file = path.join(root, ".zeros", "settings.local.toml");
    const ref = { layer: "repo-local" as const, repoRoot: root };
    readLocalLayer(ref);
    const before = readFileSync(file, "utf8");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setSettingsFileRenameForTesting(held("EPERM"));
    patchLocalLayer(ref, { env: { LOCAL_VALUE: "kept-across-restart" } });
    expect(statSync(pendingSettingsFilePath(file)).mode & 0o777).toBe(0o600);
    expect(readdirSync(path.join(root, ".zeros"))).toEqual(["settings.local.toml"]);

    relaunch();
    expect(readLocalLayer(ref).doc.env).toMatchObject({ LOCAL_VALUE: "kept-across-restart" });
    expect(readFileSync(file, "utf8")).toBe(before);
    setSettingsFileRenameForTesting(null);
    relaunch();
    expect(readLocalLayer(ref).doc.env).toMatchObject({ LOCAL_VALUE: "kept-across-restart" });
    expect(readFileSync(file, "utf8")).toContain("kept-across-restart");
    expect(pendingSettingsFileCount()).toBe(0);
  });

  it("reports a partial save, keeping zeros.db's commit, when not even a pending copy can be kept", () => {
    const root = repo("mcp-held-nowhere", '[mcp]\n[[mcp.servers]]\nname = "docs"\ncommand = "docs-server"\n');
    const file = path.join(root, ".zeros", "settings.local.toml");
    const ref = { layer: "repo-local" as const, repoRoot: root };
    readLocalLayer(ref);
    const before = readFileSync(file, "utf8");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // A file where the pending folder belongs: the copy cannot be written either.
    mkdirSync(path.dirname(path.dirname(pendingSettingsFilePath(file))), { recursive: true });
    writeFileSync(path.dirname(pendingSettingsFilePath(file)), "");
    setSettingsFileRenameForTesting(held("EPERM"));
    let failure: unknown;
    try {
      patchLocalLayer(ref, { scripts: { setup: "make" }, env: { LOCAL_VALUE: "not-in-any-message" } });
    } catch (error) {
      failure = error;
    }
    expect(String(failure)).toMatch(/Settings were saved, but .* could not be updated \(EPERM\)/);
    expect(String(failure)).not.toContain("not-in-any-message");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("not-in-any-message");
    expect(readSettingsLayer(ref).doc.scripts).toMatchObject({ setup: "make" });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readLocalLayer(ref).doc.env).toBeUndefined();
  });

  it("does not report a save whose older pending copy can neither be removed nor replaced", () => {
    const root = repo("mcp-held-stale", '[mcp]\n[[mcp.servers]]\nname = "docs"\ncommand = "docs-server"\n');
    const file = path.join(root, ".zeros", "settings.local.toml");
    const ref = { layer: "repo-local" as const, repoRoot: root };
    readLocalLayer(ref);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setSettingsFileRenameForTesting(held("EPERM"));
    patchLocalLayer(ref, { env: { FIRST_VALUE: "one" } });
    setSettingsFileRenameForTesting(null);
    fsHooks.pendingFolderLocked = true;
    try {
      expect(() => patchLocalLayer(ref, { env: { SECOND_VALUE: "two" } })).toThrow(/older copy .* could not be removed \(EACCES\)/);
      expect(readFileSync(file, "utf8")).toContain('"two"');
    } finally {
      fsHooks.pendingFolderLocked = false;
    }
    // Once the folder is writable again the newer file wins over the older copy.
    expect(readLocalLayer(ref).doc.env).toMatchObject({ FIRST_VALUE: "one", SECOND_VALUE: "two" });
    expect(readFileSync(file, "utf8")).toContain('"two"');
    expect(pendingSettingsFileCount()).toBe(0);
  });

  it("keeps a hand edit made after a held save, and keeps the save's copy aside instead of writing it over the edit", () => {
    const root = repo("mcp-held-edited", '[mcp]\n[[mcp.servers]]\nname = "docs"\ncommand = "docs-server"\n');
    const file = path.join(root, ".zeros", "settings.local.toml");
    const ref = { layer: "repo-local" as const, repoRoot: root };
    readLocalLayer(ref);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setSettingsFileRenameForTesting(held("EPERM"));
    patchLocalLayer(ref, { env: { SAVED_VALUE: "from-the-app" } });
    const edited = '[mcp]\n[[mcp.servers]]\nname = "docs"\ncommand = "docs-server"\n[env]\nHAND_VALUE = "from-an-editor"\n';
    writeFileSync(file, edited);
    setSettingsFileRenameForTesting(null);

    expect(readLocalLayer(ref).doc.env).toEqual({ HAND_VALUE: "from-an-editor" });
    expect(readFileSync(file, "utf8")).toBe(edited);
    expect(pendingSettingsFileCount()).toBe(0);
    const pendingFolder = path.dirname(pendingSettingsFilePath(file));
    const kept = readdirSync(pendingFolder).filter((name) => name.includes(".conflict-"));
    expect(kept).toHaveLength(1);
    expect(readFileSync(path.join(pendingFolder, kept[0]!), "utf8")).toContain("from-the-app");
    expect(statSync(path.join(pendingFolder, kept[0]!)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(warn.mock.calls)).toContain("changed after a save");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("from-the-app");
  });

  it("keeps a hand edit made while a save's rename was still failing, rather than recording it as the save's base", () => {
    const root = repo("mcp-held-edited-during", '[mcp]\n[[mcp.servers]]\nname = "docs"\ncommand = "docs-server"\n');
    const file = path.join(root, ".zeros", "settings.local.toml");
    const ref = { layer: "repo-local" as const, repoRoot: root };
    readLocalLayer(ref);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const edited = '[mcp]\n[[mcp.servers]]\nname = "docs"\ncommand = "docs-server"\n[env]\nHAND_VALUE = "from-an-editor"\n';
    // The editor that holds the file saves it between the save's read and its last rename attempt.
    setSettingsFileRenameForTesting((from, to) => {
      if (to === file) writeFileSync(file, edited);
      held("EPERM")();
    });
    patchLocalLayer(ref, { env: { SAVED_VALUE: "from-the-app" } });
    setSettingsFileRenameForTesting(null);

    expect(readLocalLayer(ref).doc.env).toEqual({ HAND_VALUE: "from-an-editor" });
    expect(readFileSync(file, "utf8")).toBe(edited);
    expect(pendingSettingsFileCount()).toBe(0);
    const kept = readdirSync(path.dirname(pendingSettingsFilePath(file))).filter((name) => name.includes(".conflict-"));
    expect(kept).toHaveLength(1);
    expect(JSON.stringify(warn.mock.calls)).toContain("changed after a save");
  });

  it("archives a held workspace file with the save it is still owed, and restores that save", () => {
    const main = repo("ws-held-main");
    git(main, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "init");
    const worktree = path.join(dir, "ws-held-feature");
    git(main, "worktree", "add", "-q", "-b", "feature", worktree);
    const file = path.join(worktree, ".zeros", "settings.toml");
    opSettingsWrite("workspace-local", { scripts: { setup: "before-archive" } }, worktree);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setSettingsFileRenameForTesting((from, to) => (to === file ? held("EPERM")() : renameSync(from, to)));
    opSettingsWrite("workspace-local", { scripts: { setup: "acknowledged" } }, worktree);
    expect(readFileSync(file, "utf8")).toContain("before-archive");

    backupWorkspaceSettings("ws-held", worktree);
    expect(readFileSync(workspaceSettingsBackupPath("ws-held"), "utf8")).toContain("acknowledged");
    setSettingsFileRenameForTesting(null);
    rmSync(path.join(worktree, ".zeros"), { recursive: true, force: true });
    restoreWorkspaceSettings("ws-held", worktree);
    expect(readFileSync(file, "utf8")).toContain("acknowledged");
    expect(opSettingsResolve(worktree, main).effective.scripts).toMatchObject({ setup: "acknowledged" });
  });

  it("refuses to archive a workspace with both private settings files, unless the branch tracks settings.toml", () => {
    const main = repo("ws-two-files-main");
    const commit = (cwd: string, ...args: string[]) =>
      git(cwd, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", ...args);
    commit(main, "--allow-empty", "-m", "init");
    const worktree = path.join(dir, "ws-two-files-feature");
    git(main, "worktree", "add", "-q", "-b", "feature", worktree);
    mkdirSync(path.join(worktree, ".zeros"), { recursive: true });
    writeFileSync(path.join(worktree, ".zeros", "settings.toml"), '[scripts]\nsetup = "selected"\n');
    // An archive hook can create the older name after settings were checked.
    writeFileSync(path.join(worktree, ".zeros", "settings.local.toml"), '[scripts]\nsetup = "created-by-a-hook"\n');
    expect(() => backupWorkspaceSettings("ws-two-files", worktree)).toThrow(/Both workspace settings\.toml and settings\.local\.toml exist/);
    expect(existsSync(workspaceSettingsBackupPath("ws-two-files"))).toBe(false);

    // A tracked settings.toml is the branch's own file: the private one is settings.local.toml.
    git(worktree, "add", "-f", ".zeros/settings.toml");
    commit(worktree, "-m", "track settings");
    backupWorkspaceSettings("ws-two-files", worktree);
    expect(readFileSync(workspaceSettingsBackupPath("ws-two-files"), "utf8")).toContain("created-by-a-hook");
  });

  it("builds the next save on the values a held file is still owed", () => {
    const root = repo("mcp-held-next", '[mcp]\n[[mcp.servers]]\nname = "docs"\ncommand = "docs-server"\n');
    const file = path.join(root, ".zeros", "settings.local.toml");
    const ref = { layer: "repo-local" as const, repoRoot: root };
    readLocalLayer(ref);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setSettingsFileRenameForTesting(held("EBUSY"));
    patchLocalLayer(ref, { env: { FIRST_VALUE: "one" } });
    patchLocalLayer(ref, { env: { SECOND_VALUE: "two" } });
    setSettingsFileRenameForTesting(null);
    patchLocalLayer(ref, { env: { THIRD_VALUE: "three" } });
    const text = readFileSync(file, "utf8");
    for (const value of ["docs-server", '"one"', '"two"', '"three"']) expect(text).toContain(value);
    expect(pendingSettingsFileCount()).toBe(0);
  });
});

describe("settings in zeros.db", () => {
  it("imports settings.toml once: later edits to the file do not replace the stored branch prefix, and saving them leaves the file as it is", () => {
    const file = path.join(process.env.ZEROS_USER_SETTINGS_DIR!, "settings.toml");
    writeFileSync(file, '[git]\nbranch_prefix = "develop"\n');
    importLocalSettingsAtBoot();
    expect(opSettingsResolve().effective.git).toMatchObject({ branch_prefix: "develop" });

    writeFileSync(file, '[git]\nbranch_prefix = "edited-by-hand"\n');
    expect(opSettingsResolve().effective.git).toMatchObject({ branch_prefix: "develop" });
    opSettingsWrite("user", { git: { branch_prefix: "release" } });
    expect(opSettingsResolve().effective.git).toMatchObject({ branch_prefix: "release" });
    expect(readFileSync(file, "utf8")).toBe('[git]\nbranch_prefix = "edited-by-hand"\n');
    expect(opSettingsRead("user").path).toMatch(/zeros\.db#user$/);
  });

  it("imports a repository first opened after the boot import from its own file (D53)", () => {
    importLocalSettingsAtBoot();
    const root = repo("later", '[scripts]\nsetup = "pnpm install"\n');
    expect(opSettingsResolve(root).effective.scripts).toMatchObject({ setup: "pnpm install" });
    writeFileSync(path.join(root, ".zeros", "settings.local.toml"), '[scripts]\nsetup = "npm ci"\n');
    expect(opSettingsResolve(root).effective.scripts).toMatchObject({ setup: "pnpm install" });
  });

  it("imports from each channel's own settings folder into its own database (D55)", () => {
    // git.branch_prefix lives in zeros.db for this layer: a shared database would leak Beta's edit into Stable.
    writeFileSync(path.join(settingsDir("stable-settings"), "settings.toml"), '[git]\nbranch_prefix = "stable"\n');
    useDb("stable");
    importLocalSettingsAtBoot();
    expect(opSettingsResolve().effective.git).toMatchObject({ branch_prefix: "stable" });

    writeFileSync(path.join(settingsDir("beta-settings"), "settings.toml"), '[git]\nbranch_prefix = "beta"\n');
    useDb("beta");
    importLocalSettingsAtBoot();
    expect(opSettingsResolve().effective.git).toMatchObject({ branch_prefix: "beta" });
    opSettingsWrite("user", { git: { branch_prefix: "beta-edit" } });

    process.env.ZEROS_USER_SETTINGS_DIR = path.join(dir, "stable-settings");
    useDb("stable");
    expect(opSettingsResolve().effective.git).toMatchObject({ branch_prefix: "stable" });

    process.env.ZEROS_USER_SETTINGS_DIR = path.join(dir, "beta-settings");
    useDb("beta");
    expect(opSettingsResolve().effective.git).toMatchObject({ branch_prefix: "beta-edit" });
    expect(readSettingsLayer({ layer: "user" }).doc).toEqual({ git: { branch_prefix: "beta-edit" } });
  });

  it("keeps MCP servers in the repository file while other values go to zeros.db", () => {
    const root = repo("mcp", '[mcp]\n[[mcp.servers]]\nname = "docs"\ncommand = "docs-server"\n');
    const file = path.join(root, ".zeros", "settings.local.toml");
    const ref = { layer: "repo-local" as const, repoRoot: root };
    expect(readLocalLayer(ref).doc.mcp).toEqual({ servers: [{ name: "docs", command: "docs-server" }] });

    patchLocalLayer(ref, { scripts: { setup: "make" } });
    expect(readFileSync(file, "utf8")).not.toContain("setup");
    expect(readSettingsLayer(ref).doc).toMatchObject({ scripts: { setup: "make" } });
    expect(readSettingsLayer(ref).doc.mcp).toBeUndefined();

    patchLocalLayer(ref, { mcp: { servers: [{ name: "search", command: "search-server" }] } });
    expect(readFileSync(file, "utf8")).toContain("search-server");
    expect(readLocalLayer(ref).doc).toMatchObject({
      scripts: { setup: "make" },
      mcp: { servers: [{ name: "search", command: "search-server" }] },
    });
  });

  it("imports a repository file again once a malformed one is repaired, without a relaunch", () => {
    const root = repo("repaired", "[scripts\n");
    expect(opSettingsResolve(root).warnings.join(" ")).toMatch(/malformed/);
    expect(setup(root)).toBeUndefined();
    writeOwnFile(root, '[scripts]\nsetup = "repaired-setup"\n');
    expect(setup(root)).toBe("repaired-setup");
    expect(opSettingsResolve(root).warnings.join(" ")).not.toMatch(/malformed/);
  });

  it("reports settings as unavailable to Electron until a malformed settings.toml imports", () => {
    const file = path.join(process.env.ZEROS_USER_SETTINGS_DIR!, "settings.toml");
    writeFileSync(file, '[providers.claude]\nexecutable_path = "/opt/claude"\n[git\n');
    importLocalSettingsAtBoot();
    publishSettingsSnapshot();
    expect(readSettingsSnapshot().error).toEqual(expect.any(String));

    writeFileSync(file, '[providers.claude]\nexecutable_path = "/opt/claude/bin/claude"\n');
    expect(opSettingsResolve().effective.providers).toMatchObject({ claude: { executable_path: "/opt/claude/bin/claude" } });
    expect(readSettingsSnapshot()).toEqual({
      doc: { providers: { claude: { executable_path: "/opt/claude/bin/claude" } } },
      exists: true,
    });
  });

  it("publishes only executable paths for Electron to read", () => {
    opSettingsWrite("user", {
      providers: { claude: { executable_path: "/opt/claude/bin/claude" } },
      git: { base_branch: "develop" },
    });
    publishSettingsSnapshot();
    expect(existsSync(settingsSnapshotPath())).toBe(true);
    expect(readSettingsSnapshot().doc).toEqual({ providers: { claude: { executable_path: "/opt/claude/bin/claude" } } });
  });
});

describe("the snapshot Electron reads", () => {
  it("is published before a user save returns, and a save it does not reach is reported and retried", () => {
    opSettingsWrite("user", { providers: { claude: { executable_path: "/opt/claude/a" } } });
    expect(readSettingsSnapshot().doc).toEqual({ providers: { claude: { executable_path: "/opt/claude/a" } } });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // A folder where the snapshot belongs: it cannot be replaced.
    rmSync(settingsSnapshotPath());
    mkdirSync(path.join(settingsSnapshotPath(), "occupied"), { recursive: true });
    expect(() => opSettingsWrite("user", { providers: { claude: { executable_path: "/opt/claude/b" } } })).toThrow(
      /Settings were saved, but the copy of them Zeros uses to start sign-in could not be updated/,
    );
    expect(readSettingsLayer({ layer: "user" }).doc).toMatchObject({ providers: { claude: { executable_path: "/opt/claude/b" } } });
    opSettingsResolve();
    expect(warn).toHaveBeenCalledTimes(1);

    rmSync(settingsSnapshotPath(), { recursive: true });
    // Any later read publishes it; no other settings change is needed.
    opSettingsResolve();
    expect(readSettingsSnapshot().doc).toEqual({ providers: { claude: { executable_path: "/opt/claude/b" } } });
  });
});

describe("settings that have no screen yet stay in the file (D62)", () => {
  const userFile = () => path.join(process.env.ZEROS_USER_SETTINGS_DIR!, "settings.toml");
  const build = (output: string, command: string) => `[[design.style_builds]]\noutput = "${output}"\ncommand = "${command}"\n`;

  // The key/layer pairs a screen writes today; every other stored pair must be in FILE_HELD_UNTIL_SCREEN.
  const SCREENS: Record<string, readonly StoredSettingsLayer[]> = {
    // Repository settings (repositories-panel.tsx, run-actions-section.tsx, repository-behavior-settings.tsx,
    // fetch-submodules-setting.tsx, files-to-copy-section.tsx) write the repository layer.
    "scripts.setup": ["repo-local"],
    "scripts.archive": ["repo-local"],
    "scripts.run": ["repo-local"],
    "scripts.run_actions": ["repo-local"],
    "scripts.run_mode": ["repo-local"],
    "scripts.auto_run_after_setup": ["repo-local"],
    "git.remote": ["repo-local"],
    "git.base_branch": ["repo-local"],
    "git.delete_branch_on_archive": ["repo-local"],
    "git.archive_on_merge": ["repo-local"],
    "git.fetch_submodules": ["repo-local"],
    "prompts.general": ["repo-local"],
    "models.review": ["repo-local"],
    "models.review_effort": ["repo-local"],
    "models.review_fast": ["repo-local"],
    "workspaces.path": ["repo-local"],
    "file_include_globs": ["repo-local"],
    // Git defaults (git-defaults-section.tsx) write the user layer.
    "git.branch_prefix_type": ["user"],
    "git.branch_prefix": ["user"],
    "git.name_branch_from_first_message": ["user"],
    // The Design directory menu writes the workspace layer; Design's adopt, rename and remove the repository layer.
    "design.directory": ["repo-local", "workspace-local"],
    "design.directory_id": ["repo-local", "workspace-local"],
  };
  const userScreen = (key: string) =>
    ["models.", "browser.", "computer_use.", "simulators.", "preferences."].some((prefix) => key.startsWith(prefix)) || key === "providers";

  it("lists every stored key/layer pair without a screen, and only those", () => {
    for (const entry of SETTINGS_REGISTRY) {
      const key = entry.path.join(".");
      const held = FILE_HELD_UNTIL_SCREEN[key] ?? [];
      if (entry.deprecated || entry.owner || entry.page === "internal" || key === "mcp.servers" || key === "env") {
        expect(held, key).toEqual([]);
        continue;
      }
      const screens = SCREENS[key] ?? (entry.layers.length === 1 && entry.layers[0] === "user" && userScreen(key) ? ["user"] : []);
      for (const layer of entry.layers) expect([held.includes(layer), screens.includes(layer)], `${key} in ${layer}`).toContainEqual(true);
      for (const layer of held) {
        expect(entry.layers, `${key} in ${layer}`).toContain(layer);
        expect(screens, `${key} in ${layer}`).not.toContain(layer);
      }
    }
  });

  it("picks up a personal style build added to settings.toml after the import, without keeping it in zeros.db", () => {
    writeFileSync(userFile(), '[git]\nbranch_prefix = "develop"\n');
    importLocalSettingsAtBoot();
    const root = repo("styled");
    expect(readDesignStyleBuildPreferences(root).personal.size).toBe(0);

    writeFileSync(userFile(), `[git]\nbranch_prefix = "edited"\n${build(".zeros/design-styles/app.css", "pnpm styles")}`);
    expect(opSettingsResolve(root).effective.design).toMatchObject({
      style_builds: [{ output: ".zeros/design-styles/app.css", command: "pnpm styles" }],
    });
    expect(readDesignStyleBuildPreferences(root).personal.get(".zeros/design-styles/app.css")).toMatchObject({ command: "pnpm styles" });
    // A setting with a screen in this layer still ignores the later edit.
    expect(opSettingsResolve(root).effective.git).toMatchObject({ branch_prefix: "develop" });
    expect(readSettingsLayer({ layer: "user" }).doc.design).toBeUndefined();

    writeFileSync(userFile(), '[design]\nrepository_style_builds = false\n');
    expect(readDesignStyleBuildPreferences(root)).toEqual({ personal: new Map(), repositoryBuilds: false });
  });

  it("picks up a settings.toml setup script edited after the import, while the repository's setup stays in zeros.db", () => {
    writeFileSync(userFile(), '[scripts]\nsetup = "user-setup"\n[git]\nbranch_prefix = "mine"\n');
    importLocalSettingsAtBoot();
    expect(readSettingsLayer({ layer: "user" }).doc).toEqual({ git: { branch_prefix: "mine" } });
    expect(opSettingsResolve().effective.scripts).toMatchObject({ setup: "user-setup" });

    // The user layer has no setup screen: a hand edit wins at once, and a write goes to the file.
    writeFileSync(userFile(), '[scripts]\nsetup = "edited-setup"\n[git]\nbranch_prefix = "edited"\n');
    expect(opSettingsResolve().effective.scripts).toMatchObject({ setup: "edited-setup" });
    // Git defaults write the user layer's branch prefix: zeros.db keeps it and ignores the edit.
    expect(opSettingsResolve().effective.git).toMatchObject({ branch_prefix: "mine" });
    opSettingsWrite("user", { scripts: { setup: "written-setup" }, git: { branch_prefix: "written" } });
    expect(readFileSync(userFile(), "utf8")).toContain('setup = "written-setup"');
    expect(readFileSync(userFile(), "utf8")).toContain('branch_prefix = "edited"');
    expect(readSettingsLayer({ layer: "user" }).doc).toEqual({ git: { branch_prefix: "written" } });

    // Repository settings write the repository layer's setup: zeros.db keeps it and ignores the edit.
    const root = repo("screened", '[scripts]\nsetup = "repo-setup"\n');
    expect(setup(root)).toBe("repo-setup");
    writeOwnFile(root, '[scripts]\nsetup = "edited-repo-setup"\n');
    expect(setup(root)).toBe("repo-setup");
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: root }).doc).toEqual({ scripts: { setup: "repo-setup" } });
  });

  it("keeps a workspace's Design directory in zeros.db and its setup script in the workspace file", () => {
    const main = repo("ws-main");
    git(main, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "init");
    const worktree = path.join(dir, "ws-feature");
    git(main, "worktree", "add", "-q", "-b", "feature", worktree);
    const ref = { layer: "workspace-local" as const, checkout: worktree };

    opSettingsWrite("workspace-local", { design: { directory: "designs" }, scripts: { setup: "ws-setup" } }, worktree);
    const file = path.join(worktree, ".zeros", "settings.toml");
    expect(workspaceSettingsPath(worktree)).toBe(file);
    expect(readFileSync(file, "utf8")).toContain('setup = "ws-setup"');
    expect(readFileSync(file, "utf8")).not.toContain("designs");
    expect(readSettingsLayer(ref).doc).toEqual({ design: { directory: "designs" } });

    writeFileSync(file, '[design]\ndirectory = "edited"\n[scripts]\nsetup = "edited-setup"\n', { mode: 0o600 });
    expect(opSettingsResolve(worktree, main).effective.design).toMatchObject({ directory: "designs" });
    expect(opSettingsResolve(worktree, main).effective.scripts).toMatchObject({ setup: "edited-setup" });
  });

  it("writes a repository's setting without a screen into its personal file, and a screen-backed one into zeros.db", () => {
    const root = repo("held", '[scripts]\nsetup = "make"\n');
    const file = path.join(root, ".zeros", "settings.local.toml");
    const ref = { layer: "repo-local" as const, repoRoot: root };
    expect(setup(root)).toBe("make");

    opSettingsWrite("repo-local", { scripts: { archive_required: true, archive_timeout_seconds: 90 }, design: { style_builds: [{ output: "a.css", command: "make css" }] } }, root);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("archive_required = true");
    expect(text).toContain("archive_timeout_seconds = 90");
    expect(text).toContain('command = "make css"');
    expect(readSettingsLayer(ref).doc).toEqual({ scripts: { setup: "make" } });
    expect(opSettingsRead("repo-local", root).doc).toMatchObject({
      scripts: { setup: "make", archive_required: true, archive_timeout_seconds: 90 },
      design: { style_builds: [{ output: "a.css", command: "make css" }] },
    });

    // The file is the live source: a hand edit wins at once, while the screen-backed setup keeps its stored value.
    writeFileSync(file, readFileSync(file, "utf8").replace('setup = "make"', 'setup = "edited"').replace("archive_timeout_seconds = 90", "archive_timeout_seconds = 5"));
    expect(opSettingsResolve(root).effective.scripts).toMatchObject({ setup: "make", archive_timeout_seconds: 5 });

    opSettingsWrite("repo-local", { scripts: { archive_timeout_seconds: null }, design: { style_builds: null } }, root);
    expect(readFileSync(file, "utf8")).not.toMatch(/archive_timeout_seconds|style_builds/);
    expect(opSettingsResolve(root).effective.scripts).toMatchObject({ setup: "make", archive_required: true });
  });

  it("ignores a copy an earlier import put in zeros.db and reads the file", () => {
    const root = repo("earlier", '[design]\nrepository_style_builds = false\n');
    const ref = { layer: "repo-local" as const, repoRoot: root };
    expect(readLocalLayer(ref).doc).toEqual({ design: { repository_style_builds: false } });
    withSettingsTransaction((tx) => tx.writeLayer(ref, { design: { repository_style_builds: true }, scripts: { setup: "make" } }));
    expect(readLocalLayer(ref).doc).toEqual({ design: { repository_style_builds: false }, scripts: { setup: "make" } });

    patchLocalLayer(ref, { scripts: { setup: "npm ci" } });
    expect(readSettingsLayer(ref).doc).toEqual({ scripts: { setup: "npm ci" } });
    expect(readLocalLayer(ref).doc).toEqual({ design: { repository_style_builds: false }, scripts: { setup: "npm ci" } });
  });

  it("keeps a value the retired committed file supplies when a save versions the personal file", () => {
    const root = repo("committed");
    mkdirSync(path.join(root, ".zeros"), { recursive: true });
    writeFileSync(path.join(root, ".zeros", "settings.toml"), '[prompts]\ncode_review = "Be brief."\n');
    expect(opSettingsResolve(root).effective.prompts).toMatchObject({ code_review: "Be brief." });

    opSettingsWrite("repo-local", { scripts: { setup: "make" } }, root);
    expect(readFileSync(path.join(root, ".zeros", "settings.local.toml"), "utf8")).toContain('code_review = "Be brief."');
    expect(opSettingsResolve(root).effective.prompts).toMatchObject({ code_review: "Be brief." });
    expect(setup(root)).toBe("make");
  });
});

describe("a permanently deleted workspace's settings", () => {
  it("are deleted with its record in one transaction, so a failed delete can be retried", () => {
    const checkout = path.join(dir, "deleted-workspace");
    configureWorkspaceSettingsKeyLookup((root) => (root === checkout ? "ws-deleted" : null));
    const ref = { layer: "workspace-local" as const, checkout };
    withSettingsTransaction((tx) => tx.writeLayer(ref, { design: { directory: "designs" } }));
    mkdirSync(path.dirname(workspaceSettingsBackupPath("ws-deleted")), { recursive: true });
    writeFileSync(workspaceSettingsBackupPath("ws-deleted"), "", { mode: 0o600, flag: "wx" });
    const db = openZerosDb();
    db.exec("CREATE TEMP TABLE workspace_records (id TEXT); INSERT INTO workspace_records VALUES ('ws-deleted')");
    const deleteRecord = () => db.prepare("DELETE FROM workspace_records WHERE id = 'ws-deleted'").run();
    db.exec("CREATE TEMP TRIGGER fail_settings_delete BEFORE DELETE ON workspace_settings BEGIN SELECT RAISE(ABORT, 'database is busy'); END");

    expect(() => deleteWorkspaceWithSettings("ws-deleted", deleteRecord)).toThrow("database is busy");
    expect(db.prepare("SELECT id FROM workspace_records").all()).toEqual([{ id: "ws-deleted" }]);
    expect(readSettingsLayer(ref).doc).toEqual({ design: { directory: "designs" } });
    expect(existsSync(workspaceSettingsBackupPath("ws-deleted"))).toBe(true);

    db.exec("DROP TRIGGER fail_settings_delete");
    deleteWorkspaceWithSettings("ws-deleted", deleteRecord);
    expect(db.prepare("SELECT id FROM workspace_records").all()).toEqual([]);
    expect(readSettingsLayer(ref).exists).toBe(false);
    expect(existsSync(workspaceSettingsBackupPath("ws-deleted"))).toBe(false);
  });
});

describe("a private settings file a branch tracks", () => {
  const commit = (cwd: string, ...args: string[]) =>
    git(cwd, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", ...args);
  const trackOnBranch = (cwd: string, branch: string, relative: string, text: string) => {
    git(cwd, "checkout", "-q", "-b", branch);
    mkdirSync(path.join(cwd, ".zeros"), { recursive: true });
    writeFileSync(path.join(cwd, relative), text);
    git(cwd, "add", "-f", relative);
    commit(cwd, "-m", "track settings");
  };

  it("is not read as the repository's personal settings after a branch switch", () => {
    const root = repo("tracked-later");
    commit(root, "--allow-empty", "-m", "init");
    opSettingsWrite("repo-local", { scripts: { setup: "stored" } }, root);
    expect(opSettingsResolve(root).effective.prompts).not.toMatchObject({ code_review: "from-branch" });

    trackOnBranch(root, "tracks-private", ".zeros/settings.local.toml", '[prompts]\ncode_review = "from-branch"\n');
    const resolved = opSettingsResolve(root);
    expect(resolved.effective.prompts).not.toMatchObject({ code_review: "from-branch" });
    expect(resolved.effective.scripts).toMatchObject({ setup: "stored" });
    expect(resolved.warnings.some((warning) => warning.includes("is tracked by Git"))).toBe(true);
  });

  it("is not read as a workspace's personal settings after a branch switch", () => {
    const main = repo("tracked-later-main");
    commit(main, "--allow-empty", "-m", "init");
    const worktree = path.join(dir, "tracked-later-feature");
    git(main, "worktree", "add", "-q", "-b", "feature", worktree);
    opSettingsWrite("workspace-local", { design: { directory: "designs" } }, worktree);
    expect(opSettingsResolve(worktree, main).effective.scripts).not.toMatchObject({ setup: "from-branch" });

    trackOnBranch(worktree, "tracks-private", ".zeros/settings.local.toml", '[scripts]\nsetup = "from-branch"\n');
    const resolved = opSettingsResolve(worktree, main);
    expect(resolved.effective.scripts).not.toMatchObject({ setup: "from-branch" });
    expect(resolved.effective.design).toMatchObject({ directory: "designs" });
    expect(resolved.warnings.some((warning) => warning.includes("is tracked by Git"))).toBe(true);
  });
});
