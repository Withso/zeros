import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openZerosDb, setZerosDbPathForTesting } from "../../db/database";
import { insertMcpServer } from "../../db/mcp-servers";
import { projectIdForRoot } from "../../db/projects";
import { importRepoLocalSettingsForRoot } from "../import";
import { listSettingsNotices } from "../notices";
import {
  readSettingsLayer,
  repoFolderMovedTo,
  resetSettingsStoreForTesting,
  withSettingsTransaction,
  writeSettingsLayer,
  type SettingsLayerRef,
} from "../store";

const probe = vi.hoisted(() => ({
  lstatErrors: new Map<string, string>(),
  devShift: new Set<string>(),
  realpaths: new Map<string, string>(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const fail = (code: string) => Object.assign(new Error(`${code}: simulated`), { code });
  const lstatSync = ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
    const code = probe.lstatErrors.get(String(target));
    if (code) throw fail(code);
    return actual.lstatSync(target, options);
  }) as typeof fs.lstatSync;
  const statSync = ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
    const info = actual.statSync(target, options) as fs.Stats;
    return probe.devShift.has(String(target)) ? Object.assign(Object.create(Object.getPrototypeOf(info)), info, { dev: info.dev + 1 }) : info;
  }) as typeof fs.statSync;
  const native = ((target: fs.PathLike, options?: fs.EncodingOption) =>
    probe.realpaths.get(String(target)) ?? actual.realpathSync.native(target, options)) as typeof fs.realpathSync.native;
  const realpathSync = Object.assign(
    ((target: fs.PathLike, options?: fs.EncodingOption) => actual.realpathSync(target, options)) as typeof fs.realpathSync,
    { native },
  );
  return { ...actual, lstatSync, statSync, realpathSync };
});

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
let dir: string;

beforeEach(() => {
  dir = actualFs.realpathSync(actualFs.mkdtempSync(path.join(os.tmpdir(), "zeros-repo-adoption-")));
  setZerosDbPathForTesting(path.join(dir, "zeros.db"));
  resetSettingsStoreForTesting();
});

afterEach(() => {
  probe.lstatErrors.clear();
  probe.devShift.clear();
  probe.realpaths.clear();
  setZerosDbPathForTesting(null);
  resetSettingsStoreForTesting();
  actualFs.rmSync(dir, { recursive: true, force: true });
});

/** A checkout with an origin remote, written directly so no Git subprocess runs. */
function checkout(relative: string): string {
  const root = path.join(dir, relative);
  actualFs.mkdirSync(path.join(root, ".git"), { recursive: true });
  actualFs.writeFileSync(path.join(root, ".git", "config"), '[remote "origin"]\n\turl = https://example.test/acme/widgets.git\n');
  return root;
}

const ref = (repoRoot: string): SettingsLayerRef => ({ layer: "repo-local", repoRoot });

function savedIn(relative: string): string {
  const root = checkout(relative);
  writeSettingsLayer(ref(root), { scripts: { setup: "make" } });
  return root;
}

function move(from: string, relative: string): string {
  const to = path.join(dir, relative);
  actualFs.mkdirSync(path.dirname(to), { recursive: true });
  actualFs.renameSync(from, to);
  return to;
}

const adopt = (root: string) => withSettingsTransaction((tx) => tx.adoptMovedRepoSettings(ref(root)));
const setup = (root: string) => (readSettingsLayer(ref(root)).doc.scripts as { setup?: string } | undefined)?.setup;

describe("a moved repository folder takes over its settings only when the old folder is surely gone", () => {
  it("adopts when the old folder is ENOENT and its parent is a populated folder on the same device", () => {
    const before = savedIn("code/widgets");
    const after = move(before, "code/widgets-renamed");
    expect(adopt(after)).toEqual({ from: before, fromId: projectIdForRoot(before), toId: projectIdForRoot(after) });
    expect(setup(after)).toBe("make");
  });

  it.each(["EACCES", "ESTALE", "EIO"])("adopts nothing when the old folder cannot be checked (%s)", (code) => {
    const before = savedIn("code/widgets");
    const after = move(before, "code/widgets-renamed");
    probe.lstatErrors.set(before, code);
    expect(adopt(after)).toBeNull();
    expect(setup(after)).toBeUndefined();
    expect(openZerosDb().prepare("SELECT DISTINCT repo_id FROM repo_settings").all()).toEqual([{ repo_id: projectIdForRoot(before) }]);
  });

  it("adopts nothing on Linux when the old folder's parent is left empty, as an unmounted mount point is", () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    try {
      const before = savedIn("mnt/data/widgets");
      const after = move(before, "home/widgets");
      expect(actualFs.readdirSync(path.dirname(before))).toEqual([]);
      expect(adopt(after)).toBeNull();
    } finally {
      platform.mockRestore();
    }
  });

  it("adopts on macOS when a move leaves the old parent empty", () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    try {
      const before = savedIn("old-projects/widgets");
      const after = move(before, "code/widgets");
      expect(actualFs.readdirSync(path.dirname(before))).toEqual([]);
      expect(adopt(after)).toMatchObject({ from: before });
      expect(setup(after)).toBe("make");
    } finally {
      platform.mockRestore();
    }
  });

  it("adopts nothing when the old folder's parent is on another device", () => {
    const before = savedIn("code/widgets");
    const after = move(before, "code/widgets-renamed");
    probe.devShift.add(path.dirname(before));
    expect(adopt(after)).toBeNull();
  });

  it("re-keys a case-only rename on a case-insensitive volume, where the old spelling still resolves", () => {
    const before = savedIn("code/Widgets");
    const after = checkout("code/widgets");
    // Linux is case-sensitive: stand in for macOS/Windows, where the old spelling names the renamed folder.
    probe.realpaths.set(before, after);
    expect(repoFolderMovedTo(before, after)).toBe(true);
    expect(adopt(after)).toMatchObject({ from: before, toId: projectIdForRoot(after) });
    expect(setup(after)).toBe("make");
  });

  it("leaves two folders that differ only in case alone on a case-sensitive volume", () => {
    const before = savedIn("code/Widgets");
    const after = checkout("code/widgets");
    expect(repoFolderMovedTo(before, after)).toBe(false);
    expect(adopt(after)).toBeNull();
  });

  it("does not count a gone folder holding only deprecated rows as a candidate", () => {
    const deprecated = savedIn("code/old-copy");
    openZerosDb().prepare("UPDATE repo_settings SET deprecated_at = datetime('now') WHERE repo_id = ?").run(projectIdForRoot(deprecated));
    actualFs.rmSync(deprecated, { recursive: true, force: true });
    const before = savedIn("code/widgets");
    const after = move(before, "code/widgets-renamed");
    // Only the live folder's rows count, so the one real candidate is adopted rather than nothing.
    expect(adopt(after)).toMatchObject({ from: before });
    expect(setup(after)).toBe("make");
  });

  it("adopts nothing from a gone folder that holds only deprecated rows", () => {
    const before = savedIn("code/widgets");
    openZerosDb().prepare("UPDATE repo_settings SET deprecated_at = datetime('now')").run();
    const after = move(before, "code/widgets-renamed");
    expect(adopt(after)).toBeNull();
  });
});

describe("a moved folder's MCP servers", () => {
  it("names the operation that restores a moved server removed for its name", () => {
    const before = savedIn("code/widgets");
    const after = move(before, "code/widgets-renamed");
    const server = (repoId: string) => ({ name: "search", transport: "http" as const, url: "https://mcp.example.test/mcp", source: "added" as const, repoId });
    insertMcpServer(server(projectIdForRoot(before)));
    insertMcpServer(server(projectIdForRoot(after)));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(importRepoLocalSettingsForRoot(after)).toEqual({ status: "adopted", from: before });
      expect(log.mock.calls.map(([line]) => String(line)).find((line) => line.includes("search"))).toContain("mcp.restoreServer");
    } finally {
      log.mockRestore();
    }
  });

  it("D63: tells the person once, with a free name for Undo, after the move commits", () => {
    const before = savedIn("code/widgets");
    const after = move(before, "code/widgets-renamed");
    const server = (repoId: string) => ({ name: "search", transport: "http" as const, url: "https://mcp.example.test/mcp", source: "added" as const, repoId });
    const moved = insertMcpServer(server(projectIdForRoot(before)));
    insertMcpServer(server(projectIdForRoot(after)));
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(importRepoLocalSettingsForRoot(after)).toEqual({ status: "adopted", from: before });
    expect(listSettingsNotices()).toEqual([
      expect.objectContaining({ kind: "mcp-server-removed", file: after, serverId: moved.id, server: "search", restoreAs: "search-2" }),
    ]);
  });

  it("D63: tells nothing when no moved server clashed", () => {
    const before = savedIn("code/widgets");
    const after = move(before, "code/widgets-renamed");
    insertMcpServer({ name: "search", transport: "http", url: "https://mcp.example.test/mcp", source: "added", repoId: projectIdForRoot(before) });
    expect(importRepoLocalSettingsForRoot(after)).toEqual({ status: "adopted", from: before });
    expect(listSettingsNotices()).toEqual([]);
  });
});
