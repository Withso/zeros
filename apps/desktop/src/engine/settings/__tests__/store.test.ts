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
    writeSettingsLayer(user, { git: { remote: "origin", base_branch: "main" }, env: { A: "1" } });
    patchSettingsLayer(user, { git: { base_branch: null }, env: { B: "2" } });
    expect(readSettingsLayer(user).doc).toEqual({ git: { remote: "origin" }, env: { A: "1", B: "2" } });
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

  it("keys repository rows by the repos.id derivation and workspaces by id or path", () => {
    const repo = path.join(dir, "repo");
    writeSettingsLayer({ layer: "repo-local", repoRoot: repo }, { scripts: { setup: "make" } });
    expect(rows("repo_settings").map((row) => [row.repo_id, row.root_path, row.key, row.identity_key])).toEqual([
      [projectIdForRoot(repo), repo, "scripts_setup", null],
    ]);
    const checkout = path.join(dir, "wt");
    writeSettingsLayer({ layer: "workspace-local", checkout }, { git: { base_branch: "a" } });
    configureWorkspaceSettingsKeyLookup((root) => (root === checkout ? "ws-1" : null));
    writeSettingsLayer({ layer: "workspace-local", checkout }, { git: { base_branch: "b" } });
    expect(rows("workspace_settings").map((row) => [row.workspace_key, row.value])).toEqual([
      [`path:${checkout}`, "a"],
      ["ws-1", "b"],
    ]);
    expect(readSettingsLayer({ layer: "workspace-local", checkout }).doc).toEqual({ git: { base_branch: "b" } });
    expect(readSettingsLayer({ layer: "user" }).exists).toBe(false);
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
});
