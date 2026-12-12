import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  openZerosDb,
  resumeZerosDbAfterRuntimeHandoff,
  sealZerosDbForRuntimeHandoff,
  setZerosDbPathForTesting,
} from "../../db/database";
import { projectIdForRoot } from "../../db/projects";
import {
  configureWorkspaceSettingsKeyLookup,
  deleteWorkspaceSettings,
  onSettingsCommit,
  patchSettingsLayer,
  readSettingsLayer,
  resetSettingsStoreForTesting,
  settingsStoreGeneration,
  withSettingsTransaction,
  writeSettingsLayer,
  type SettingsLayerRef,
} from "../store";

let dir: string;
const user: SettingsLayerRef = { layer: "user" };

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "zeros-settings-store-")));
  setZerosDbPathForTesting(path.join(dir, "zeros.db"));
  resetSettingsStoreForTesting();
});

afterEach(() => {
  resumeZerosDbAfterRuntimeHandoff();
  setZerosDbPathForTesting(null);
  rmSync(dir, { recursive: true, force: true });
});

function rows(table: string) {
  return openZerosDb().prepare(`SELECT * FROM ${table} ORDER BY key`).all() as Array<Record<string, unknown>>;
}

describe("settings store", () => {
  it("reads an empty layer as missing", () => {
    expect(readSettingsLayer(user)).toEqual({ doc: {}, exists: false });
  });

  it("writes a layer as rows and reads back the same nested document", () => {
    const doc = { git: { base_branch: "develop" }, scripts: { setup: "pnpm i" }, future: { knob: 1 } };
    writeSettingsLayer(user, doc);
    expect(readSettingsLayer(user)).toEqual({ doc, exists: true });
    expect(rows("settings").map((row) => [row.key, row.value, row.scope, row.version])).toEqual([
      ["_extra", JSON.stringify({ toml: "[future]\nknob = 1\n" }), "mac", 1],
      ["git_base_branch", "develop", "mac", 1],
      ["scripts_setup", "pnpm i", "mac", 1],
    ]);
  });

  it("bumps a row's version only when its value changes and deletes removed keys", () => {
    writeSettingsLayer(user, { git: { remote: "origin", base_branch: "main" } });
    writeSettingsLayer(user, { git: { remote: "origin", base_branch: "develop" } });
    expect(rows("settings").map((row) => [row.key, row.version])).toEqual([
      ["git_base_branch", 2],
      ["git_remote", 1],
    ]);
    writeSettingsLayer(user, { git: { remote: "origin", base_branch: null } });
    expect(rows("settings").map((row) => row.key)).toEqual(["git_remote"]);
  });

  it("patches with bridge semantics: tables merge and null deletes", () => {
    writeSettingsLayer(user, { git: { remote: "origin", base_branch: "main" }, scripts: { setup: "a" } });
    patchSettingsLayer(user, { git: { base_branch: null }, scripts: { run: "b" } });
    expect(readSettingsLayer(user).doc).toEqual({ git: { remote: "origin" }, scripts: { setup: "a", run: "b" } });
  });

  it("never touches internal rows that share the settings table", () => {
    openZerosDb().prepare("INSERT INTO settings (key, value, scope) VALUES ('state-db-migrated', '1', 'local')").run();
    writeSettingsLayer(user, { git: { remote: "origin" } });
    writeSettingsLayer(user, {});
    expect(rows("settings").map((row) => [row.key, row.scope])).toEqual([["state-db-migrated", "local"]]);
    expect(readSettingsLayer(user)).toEqual({ doc: {}, exists: false });
  });

  it("keeps rows a newer build wrote", () => {
    openZerosDb()
      .prepare("INSERT INTO settings (key, value, scope, version) VALUES ('appearance_future_option', 'x', 'mac', 1)")
      .run();
    writeSettingsLayer(user, { git: { remote: "origin" } });
    expect(rows("settings").map((row) => row.key)).toEqual(["appearance_future_option", "git_remote"]);
  });

  it("keys repository rows by the repos.id derivation and moves a checkout's path rows to its workspace id", () => {
    const repo = path.join(dir, "repo");
    writeSettingsLayer({ layer: "repo-local", repoRoot: repo }, { scripts: { setup: "make" } });
    expect(rows("repo_settings").map((row) => [row.repo_id, row.root_path, row.key, row.identity_key])).toEqual([
      [projectIdForRoot(repo), repo, "scripts_setup", null],
    ]);
    const checkout = path.join(dir, "wt");
    writeSettingsLayer({ layer: "workspace-local", checkout }, { git: { base_branch: "a" } });
    configureWorkspaceSettingsKeyLookup((root) => (root === checkout ? "ws-1" : null));
    writeSettingsLayer({ layer: "workspace-local", checkout }, { git: { base_branch: "b" } });
    expect(rows("workspace_settings").map((row) => [row.workspace_key, row.value])).toEqual([["ws-1", "b"]]);
    expect(readSettingsLayer({ layer: "workspace-local", checkout }).doc).toEqual({ git: { base_branch: "b" } });
    expect(readSettingsLayer({ layer: "user" }).exists).toBe(false);
  });

  it("does not bring back a deleted workspace's settings through its checkout's earlier path-keyed read", () => {
    const checkout = path.join(dir, "kept-checkout");
    let registered: string | null = null;
    configureWorkspaceSettingsKeyLookup((root) => (root === checkout ? registered : null));
    const ref: SettingsLayerRef = { layer: "workspace-local", checkout };
    writeSettingsLayer(ref, { git: { base_branch: "before-registration" } });
    expect(readSettingsLayer(ref).doc).toEqual({ git: { base_branch: "before-registration" } });
    registered = "ws-kept";
    expect(readSettingsLayer(ref).doc).toEqual({ git: { base_branch: "before-registration" } });
    deleteWorkspaceSettings("ws-kept");
    registered = null;
    expect(readSettingsLayer(ref)).toMatchObject({ doc: {}, exists: false });
  });

  it("retries moving a registered checkout's rows after a failed attempt", () => {
    const checkout = path.join(dir, "retried-checkout");
    let registered: string | null = null;
    configureWorkspaceSettingsKeyLookup((root) => (root === checkout ? registered : null));
    const ref: SettingsLayerRef = { layer: "workspace-local", checkout };
    writeSettingsLayer(ref, { git: { base_branch: "kept" } });
    registered = "ws-retried";
    const db = openZerosDb();
    db.exec("CREATE TEMP TRIGGER fail_relink BEFORE UPDATE ON workspace_settings BEGIN SELECT RAISE(ABORT, 'database is busy'); END");
    expect(() => readSettingsLayer(ref)).toThrow("database is busy");
    db.exec("DROP TRIGGER fail_relink");
    expect(readSettingsLayer(ref).doc).toEqual({ git: { base_branch: "kept" } });
    expect(rows("workspace_settings").map((row) => row.workspace_key)).toEqual(["ws-retried"]);
  });

  it("serves reads from cache, invalidated by commits, and returns copies", () => {
    writeSettingsLayer(user, { git: { remote: "origin" } });
    const first = readSettingsLayer(user);
    (first.doc.git as Record<string, unknown>).remote = "mutated";
    // A direct SQL edit is invisible until a store commit: reads come from the cache.
    openZerosDb().prepare("UPDATE settings SET value = 'direct' WHERE key = 'git_remote'").run();
    expect(readSettingsLayer(user).doc).toEqual({ git: { remote: "origin" } });
    const before = settingsStoreGeneration();
    writeSettingsLayer(user, { git: { remote: "upstream" } });
    expect(settingsStoreGeneration()).toBe(before + 1);
    expect(readSettingsLayer(user).doc).toEqual({ git: { remote: "upstream" } });
  });

  it("notifies listeners once per commit with the changed layers only", () => {
    const seen: SettingsLayerRef[][] = [];
    const stop = onSettingsCommit((refs) => seen.push(refs));
    const repo: SettingsLayerRef = { layer: "repo-local", repoRoot: path.join(dir, "repo") };
    withSettingsTransaction((tx) => {
      tx.writeLayer(user, { git: { remote: "origin" } });
      tx.writeLayer(repo, { scripts: { setup: "make" } });
    });
    writeSettingsLayer(user, { git: { remote: "origin" } });
    stop();
    writeSettingsLayer(user, {});
    expect(seen).toEqual([[user, repo]]);
  });

  it("rolls back every layer when a transaction fails", () => {
    const listener: SettingsLayerRef[][] = [];
    onSettingsCommit((refs) => listener.push(refs));
    expect(() =>
      withSettingsTransaction((tx) => {
        tx.writeLayer(user, { git: { remote: "origin" } });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(readSettingsLayer(user).exists).toBe(false);
    expect(listener).toEqual([]);
  });

  it("keeps answering reads from cache while the database is sealed for a runtime handoff", () => {
    writeSettingsLayer(user, { git: { base_branch: "develop" } });
    readSettingsLayer(user);
    sealZerosDbForRuntimeHandoff();
    expect(readSettingsLayer(user).doc).toEqual({ git: { base_branch: "develop" } });
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: dir }).error).toMatch(/unavailable/);
    expect(() => writeSettingsLayer(user, {})).toThrow(expect.objectContaining({ code: "SETTINGS_UNAVAILABLE" }));
    resumeZerosDbAfterRuntimeHandoff();
    expect(readSettingsLayer(user).doc).toEqual({ git: { base_branch: "develop" } });
  });

  it("refuses MCP servers and literal environment values in any layer, keeping vault markers", () => {
    const repo: SettingsLayerRef = { layer: "repo-local", repoRoot: path.join(dir, "repo") };
    const server = { name: "s", transport: "http", url: "https://example.invalid/mcp", headers: { Authorization: "Bearer literal-header" } };
    expect(() => writeSettingsLayer(user, { mcp: { servers: [server] } })).toThrow(/MCP servers/);
    expect(() => writeSettingsLayer(repo, { mcp: { servers: [server] } })).toThrow(/MCP servers/);
    expect(() => writeSettingsLayer(user, { env: { API_KEY: "literal-env" } })).toThrow(/vault/);
    expect(() => patchSettingsLayer(repo, { env: { API_KEY: "literal-env" } })).toThrow(/vault/);
    writeSettingsLayer(user, { env: { API_KEY: "${zeros.secret}" } });
    expect(readSettingsLayer(user).doc).toEqual({ env: { API_KEY: "${zeros.secret}" } });
    const stored = JSON.stringify([rows("settings"), rows("repo_settings")]);
    expect(stored).not.toContain("literal-header");
    expect(stored).not.toContain("literal-env");
  });

  it("throws instead of silently skipping a user row whose key is held by an internal flag", () => {
    openZerosDb().prepare("INSERT INTO settings (key, value, scope) VALUES ('git_remote', 'flag', 'local')").run();
    expect(() => writeSettingsLayer(user, { git: { remote: "origin" } })).toThrow(/git_remote/);
    expect(() => withSettingsTransaction((tx) => tx.setFlag("git_remote", "other"))).not.toThrow();
    openZerosDb().prepare("INSERT INTO settings (key, value, scope) VALUES ('git_base_branch', 'main', 'mac')").run();
    expect(() => withSettingsTransaction((tx) => tx.setFlag("git_base_branch", "1"))).toThrow(/git_base_branch/);
    expect(rows("settings").map((row) => [row.key, row.value, row.scope])).toEqual([
      ["git_base_branch", "main", "mac"],
      ["git_remote", "other", "local"],
    ]);
  });

  it("never caches a value read inside a transaction that rolls back", () => {
    writeSettingsLayer(user, { git: { remote: "origin" } });
    readSettingsLayer(user);
    expect(() =>
      withSettingsTransaction((tx) => {
        tx.writeLayer(user, { git: { remote: "rolled-back" } });
        // Reads inside the transaction see its own writes, not the committed cache.
        expect(readSettingsLayer(user).doc).toEqual({ git: { remote: "rolled-back" } });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(readSettingsLayer(user).doc).toEqual({ git: { remote: "origin" } });
  });

  it("announces nested changes only when the outermost transaction commits", () => {
    const seen: SettingsLayerRef[][] = [];
    onSettingsCommit((refs) => seen.push(refs));
    const before = settingsStoreGeneration();
    expect(() =>
      withSettingsTransaction(() => {
        writeSettingsLayer(user, { git: { remote: "inner" } });
        expect(seen).toEqual([]);
        expect(settingsStoreGeneration()).toBe(before);
        throw new Error("outer fails");
      }),
    ).toThrow("outer fails");
    expect(seen).toEqual([]);
    expect(readSettingsLayer(user).exists).toBe(false);

    const repo: SettingsLayerRef = { layer: "repo-local", repoRoot: path.join(dir, "repo") };
    withSettingsTransaction((tx) => {
      writeSettingsLayer(user, { git: { remote: "inner" } });
      // A failed inner transaction rolls back to its savepoint and announces nothing.
      expect(() =>
        withSettingsTransaction((inner) => {
          inner.writeLayer(repo, { scripts: { setup: "make" } });
          throw new Error("inner fails");
        }),
      ).toThrow("inner fails");
      expect(seen).toEqual([]);
      tx.writeLayer(user, { git: { remote: "outer" } });
    });
    expect(seen).toEqual([[user]]);
    expect(settingsStoreGeneration()).toBe(before + 1);
    expect(readSettingsLayer(user).doc).toEqual({ git: { remote: "outer" } });
    expect(readSettingsLayer(repo).exists).toBe(false);
  });

  it("lets a residual value an older build wrote win over the stale typed row it could not see", () => {
    const db = openZerosDb();
    const insert = db.prepare("INSERT INTO settings (key, value, scope, version, updated_at) VALUES (?, ?, 'mac', 1, ?)");
    insert.run("git_remote", "typed", "2026-01-01 00:00:00");
    insert.run("_extra", JSON.stringify({ toml: '[git]\nremote = "older-build-edit"\n' }), "2026-01-02 00:00:00");
    expect(readSettingsLayer(user).doc).toEqual({ git: { remote: "older-build-edit" } });
    // The next write folds the residual value back into its typed row.
    patchSettingsLayer(user, { scripts: { setup: "make" } });
    expect(rows("settings").map((row) => [row.key, row.value])).toEqual([
      ["git_remote", "older-build-edit"],
      ["scripts_setup", "make"],
    ]);

    resetSettingsStoreForTesting();
    db.prepare("DELETE FROM settings").run();
    insert.run("git_remote", "typed", "2026-01-03 00:00:00");
    insert.run("_extra", JSON.stringify({ toml: '[git]\nremote = "stale"\n' }), "2026-01-02 00:00:00");
    expect(readSettingsLayer(user).doc).toEqual({ git: { remote: "typed" } });
  });
});
