import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openZerosDb, setZerosDbPathForTesting } from "../../db/database";
import { patchLocalLayer, readLocalLayer, resetLocalSettingsLayersForTesting } from "../local-layers";
import {
  composeSettingsPatches,
  pendingSettingsFileCount,
  pendingSettingsFilePath,
  resetPendingSettingsFilesForTesting,
  setSettingsFileRenameForTesting,
} from "../files";
import {
  applySettingsNoticeChange,
  listSettingsNotices,
  markSettingsNoticeShown,
  onSettingsNoticesChanged,
  recordMcpImportNotices,
  recordMcpKeysMoved,
  recordMcpServerRemoved,
  settingsChangeNames,
} from "../notices";
import { insertMcpServer, restoreMcpServer, softDeleteMcpServer } from "../../db/mcp-servers";
import { resetSettingsStoreForTesting } from "../store";

let dir: string;
const saved = { settingsDir: process.env.ZEROS_USER_SETTINGS_DIR, dataDir: process.env.ZEROS_DATA_DIR };

const held = () => {
  throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
};

function repo(name: string, text: string): { root: string; file: string } {
  const root = path.join(dir, name);
  mkdirSync(path.join(root, ".zeros"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "pipe" });
  const file = path.join(root, ".zeros", "settings.local.toml");
  writeFileSync(file, text);
  return { root, file };
}

function relaunch(): void {
  resetSettingsStoreForTesting();
  resetLocalSettingsLayersForTesting();
}

const setAsideCopies = (file: string) =>
  readdirSync(path.dirname(pendingSettingsFilePath(file))).filter((name) => name.includes(".conflict-"));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "zeros-settings-notices-")));
  process.env.ZEROS_DATA_DIR = path.join(dir, "data");
  const user = path.join(dir, "user");
  mkdirSync(user, { recursive: true });
  process.env.ZEROS_USER_SETTINGS_DIR = user;
  setZerosDbPathForTesting(path.join(dir, "db", "zeros.db"));
  relaunch();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  setSettingsFileRenameForTesting(null);
  resetPendingSettingsFilesForTesting();
  vi.restoreAllMocks();
  setZerosDbPathForTesting(null);
  relaunch();
  for (const [key, value] of [
    ["ZEROS_USER_SETTINGS_DIR", saved.settingsDir],
    ["ZEROS_DATA_DIR", saved.dataDir],
  ] as const)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(dir, { recursive: true, force: true });
});

describe("D66: a change Zeros could not apply because the file was edited first", () => {
  const BEFORE = '[mcp]\n[[mcp.servers]]\nname = "docs"\ncommand = "docs-server"\n';
  const EDITED = `${BEFORE}[env]\nHAND_VALUE = "from-an-editor"\n`;

  /** A save the held file never received, then a hand edit before Zeros retried. */
  function setAside(patch: Parameters<typeof patchLocalLayer>[1], patches: Array<Parameters<typeof patchLocalLayer>[1]> = []) {
    const { root, file } = repo("held", BEFORE);
    const ref = { layer: "repo-local" as const, repoRoot: root };
    readLocalLayer(ref);
    setSettingsFileRenameForTesting(held);
    patchLocalLayer(ref, patch);
    for (const next of patches) patchLocalLayer(ref, next);
    writeFileSync(file, EDITED);
    setSettingsFileRenameForTesting(null);
    readLocalLayer(ref);
    return { root, file, ref };
  }

  it("keeps the hand edit and tells the person once which setting was not applied, without its value", () => {
    const changed = vi.fn();
    const off = onSettingsNoticesChanged(changed);
    const { file, ref } = setAside({ env: { SAVED_VALUE: "from-the-app" } });
    off();

    expect(readFileSync(file, "utf8")).toBe(EDITED);
    expect(readLocalLayer(ref).doc.env).toEqual({ HAND_VALUE: "from-an-editor" });
    expect(changed).toHaveBeenCalled();
    const notices = listSettingsNotices();
    expect(notices).toEqual([
      expect.objectContaining({ kind: "change-not-applied", file, setting: "env.SAVED_VALUE", more: 0 }),
    ]);
    expect(JSON.stringify(notices)).not.toContain("from-the-app");
    const rows = JSON.stringify(openZerosDb().prepare("SELECT * FROM settings").all());
    expect(rows).not.toContain("from-the-app");

    markSettingsNoticeShown(notices[0]!.id);
    expect(listSettingsNotices()).toEqual([]);
    relaunch();
    readLocalLayer(ref);
    expect(listSettingsNotices()).toEqual([]);
  });

  it("applies the set-aside change on top of the hand edit with Use Zeros' change, and removes the copy", () => {
    const { file, ref } = setAside({ env: { SAVED_VALUE: "from-the-app" } });
    const [notice] = listSettingsNotices();
    markSettingsNoticeShown(notice!.id);
    expect(setAsideCopies(file)).toHaveLength(1);

    applySettingsNoticeChange(notice!.id);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("from-an-editor");
    expect(text).toContain("from-the-app");
    expect(readLocalLayer(ref).doc.env).toEqual({ HAND_VALUE: "from-an-editor", SAVED_VALUE: "from-the-app" });
    expect(setAsideCopies(file)).toHaveLength(0);
    expect(pendingSettingsFileCount()).toBe(0);
    expect(() => applySettingsNoticeChange(notice!.id)).toThrow(/no longer available/);
  });

  it("names every setting held by saves that waited one after another", () => {
    setAside({ env: { FIRST: "one" } }, [{ env: { SECOND: "two" } }]);
    expect(listSettingsNotices()).toEqual([expect.objectContaining({ setting: "env.FIRST", more: 1 })]);
  });

  it("refuses to apply into a settings file that is no longer valid TOML", () => {
    const { file } = setAside({ env: { SAVED_VALUE: "from-the-app" } });
    writeFileSync(file, "not = [valid");
    const [notice] = listSettingsNotices();
    expect(() => applySettingsNoticeChange(notice!.id)).toThrow(/isn’t valid TOML/);
    expect(readFileSync(file, "utf8")).toBe("not = [valid");
    expect(setAsideCopies(file)).toHaveLength(1);
  });

  it("does not recreate a removed checkout", () => {
    const { root } = setAside({ env: { SAVED_VALUE: "from-the-app" } });
    rmSync(root, { recursive: true, force: true });
    const [notice] = listSettingsNotices();
    expect(() => applySettingsNoticeChange(notice!.id)).toThrow(/no longer exists/);
    expect(existsSync(root)).toBe(false);
  });

  it("leaves a copy an older build wrote, which records no change, as it was: set aside, no notice", () => {
    const { root, file } = repo("older-copy", BEFORE);
    const ref = { layer: "repo-local" as const, repoRoot: root };
    readLocalLayer(ref);
    const pending = pendingSettingsFilePath(file);
    mkdirSync(path.dirname(pending), { recursive: true });
    writeFileSync(pending, `# zeros-pending-base: sha256:${"0".repeat(64)}\n${BEFORE}[env]\nOLD = "1"\n`);
    readLocalLayer(ref);
    expect(setAsideCopies(file)).toHaveLength(1);
    expect(listSettingsNotices()).toEqual([]);
  });
});

describe("D68: keys the MCP import moved to secure storage", () => {
  it("is listed until shown, then never again", () => {
    const file = path.join(dir, "user", "settings.toml");
    recordMcpKeysMoved(file);
    const [notice] = listSettingsNotices();
    expect(notice).toEqual(expect.objectContaining({ kind: "mcp-keys-moved", file }));
    expect(notice).not.toHaveProperty("setting");
    markSettingsNoticeShown(notice!.id);
    expect(listSettingsNotices()).toEqual([]);
    expect(() => applySettingsNoticeChange(notice!.id)).toThrow(/no longer available/);
  });

  it("keeps at most twenty notices, dropping shown ones first", () => {
    recordMcpKeysMoved("/unshown");
    for (let i = 0; i < 25; i++) {
      recordMcpKeysMoved(`/shown-${i}`);
      const latest = listSettingsNotices().find((n) => n.file === `/shown-${i}`)!;
      markSettingsNoticeShown(latest.id);
    }
    const count = openZerosDb().prepare("SELECT COUNT(*) AS n FROM settings WHERE key GLOB 'settings_notice:*'").get() as { n: number };
    expect(count.n).toBe(20);
    expect(listSettingsNotices().map((n) => n.file)).toEqual(["/unshown"]);
  });
});

describe("D11, D68, D60: what the one-time MCP import tells the person", () => {
  const userFile = () => path.join(dir, "user", "settings.toml");
  const report = (over: Partial<Parameters<typeof recordMcpImportNotices>[0]> = {}) => ({
    servers: 3,
    movedKeyFiles: [] as string[],
    repositoryNotices: [] as Array<{ repoId: string; root: string; servers: string[] }>,
    ...over,
  });

  it("D11: one notice with how many servers moved to This computer, shown once", () => {
    recordMcpImportNotices(report(), userFile());
    const notices = listSettingsNotices();
    expect(notices).toEqual([expect.objectContaining({ kind: "mcp-servers-moved", file: userFile(), count: 3 })]);
    markSettingsNoticeShown(notices[0]!.id);
    expect(listSettingsNotices()).toEqual([]);
  });

  it("D11: tells nothing when no server moved", () => {
    recordMcpImportNotices(report({ servers: 0 }), userFile());
    expect(listSettingsNotices()).toEqual([]);
  });

  it("D68 and D60: keys moved, then one notice per repository naming the servers whose worktree choice now applies to it", () => {
    recordMcpImportNotices(
      report({
        servers: 2,
        movedKeyFiles: [userFile()],
        repositoryNotices: [
          { repoId: "r1", root: "/code/api", servers: ["Linear", "Sentry"] },
          { repoId: "r2", root: "/code/web", servers: [] },
        ],
      }),
      userFile(),
    );
    const notices = listSettingsNotices();
    expect(notices.map((n) => n.kind).sort()).toEqual(["mcp-keys-moved", "mcp-servers-moved", "mcp-worktree-choices"]);
    expect(notices.find((n) => n.kind === "mcp-worktree-choices")).toEqual(
      expect.objectContaining({ file: "/code/api", servers: ["Linear", "Sentry"] }),
    );
    for (const notice of notices) markSettingsNoticeShown(notice.id);
    expect(listSettingsNotices()).toEqual([]);
  });
});

describe("D63: a moved folder's server removed because the folder already had one by that name", () => {
  const server = (name: string, repoId: string) =>
    insertMcpServer({ name, transport: "http", url: "https://mcp.example.test/mcp", source: "added", repoId });

  it("offers Undo under a free name while the server is still removed, and is shown once", () => {
    server("Linear", "repo-1");
    server("Linear-2", "repo-1");
    const moved = server("Linear", "repo-2");
    // The move removes the clash and re-keys it to the folder's id.
    softDeleteMcpServer(moved.id);
    openZerosDb().prepare("UPDATE mcp_servers SET repo_id = 'repo-1' WHERE id = ?").run(moved.id);
    recordMcpServerRemoved("/code/api", { id: moved.id, name: "Linear" });
    const [notice] = listSettingsNotices();
    expect(notice).toEqual(
      expect.objectContaining({ kind: "mcp-server-removed", file: "/code/api", serverId: moved.id, server: "Linear", restoreAs: "Linear-3" }),
    );
    expect(restoreMcpServer(moved.id, { name: notice!.restoreAs! }).name).toBe("Linear-3");
    markSettingsNoticeShown(notice!.id);
    expect(listSettingsNotices()).toEqual([]);
  });

  it("drops the notice once the server is no longer removed", () => {
    const moved = server("Linear", "repo-1");
    softDeleteMcpServer(moved.id);
    recordMcpServerRemoved("/code/api", { id: moved.id, name: "Linear" });
    restoreMcpServer(moved.id);
    expect(listSettingsNotices()).toEqual([]);
    const count = openZerosDb().prepare("SELECT COUNT(*) AS n FROM settings WHERE key GLOB 'settings_notice:*'").get() as { n: number };
    expect(count.n).toBe(0);
  });
});

describe("the names a change holds", () => {
  it("names table keys one level down and leaves out bookkeeping", () => {
    expect(
      settingsChangeNames({
        $schema: "x",
        settings_version: 2,
        mcp: { servers: [] },
        env: { A: "1", B: null },
        tool_approvals_enabled: true,
        design: { style_builds: { web: { command: "x" } } },
      }),
    ).toEqual(["mcp.servers", "env.A", "env.B", "tool_approvals_enabled", "design.style_builds"]);
  });

  it("composes one save's change after another's", () => {
    expect(
      composeSettingsPatches({ env: { A: "1", B: "2" }, scripts: { setup: "a" } }, { env: { B: null, C: "3" }, mcp: { servers: [] } }),
    ).toEqual({ env: { A: "1", B: null, C: "3" }, scripts: { setup: "a" }, mcp: { servers: [] } });
  });
});
