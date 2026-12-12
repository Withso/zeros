import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openZerosDb, setZerosDbPathForTesting } from "../../db/database";
import {
  importAllRepoLocalSettings,
  importRepoLocalSettingsForRoot,
  importUserSettingsToml,
  importWorkspaceLocalSettings,
  REPO_LOCAL_SETTINGS_IMPORT_FLAG,
  USER_SETTINGS_IMPORT_FLAG,
} from "../import";
import { readSettingsLayer, resetSettingsStoreForTesting, writeSettingsLayer } from "../store";
import { workspaceSettingsBackupPath } from "../workspace-settings-backup";

let root: string;
let userDir: string;
const inheritedDataDir = process.env.ZEROS_DATA_DIR;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRepo(name: string): string {
  const repo = path.join(root, name);
  mkdirSync(path.join(repo, ".zeros"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  return repo;
}

function flag(key: string): string | null {
  const row = openZerosDb().prepare("SELECT value FROM settings WHERE key = ? AND scope = 'local'").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

function snapshot(file: string) {
  return { text: readFileSync(file, "utf8"), mtime: statSync(file).mtimeMs };
}

function addWorkspaceRow(row: { id: string; repoRoot: string; path: string; placement?: string; archivedAt?: number | null }) {
  openZerosDb()
    .prepare(
      `INSERT INTO workspaces (id, repo_slug, repo_root, branch, base_branch, path, status, created_at, placement, organization_id, archived_at)
       VALUES (?, 'repo', ?, ?, 'main', ?, 'ready', 0, ?, ?, ?)`,
    )
    .run(row.id, row.repoRoot, row.id, row.path, row.placement ?? "local", row.placement === "cloud" ? "org_1" : null, row.archivedAt ?? null);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "zeros-settings-import-")));
  userDir = path.join(root, "user");
  mkdirSync(userDir, { recursive: true });
  process.env.ZEROS_USER_SETTINGS_DIR = userDir;
  process.env.ZEROS_DATA_DIR = path.join(root, "data");
  setZerosDbPathForTesting(path.join(root, "zeros.db"));
  resetSettingsStoreForTesting();
});

afterEach(() => {
  setZerosDbPathForTesting(null);
  delete process.env.ZEROS_USER_SETTINGS_DIR;
  process.env.ZEROS_DATA_DIR = inheritedDataDir;
  rmSync(root, { recursive: true, force: true });
});

describe("user settings.toml import", () => {
  it("marks a missing file as imported", () => {
    expect(importUserSettingsToml()).toEqual({ status: "empty" });
    expect(flag(USER_SETTINGS_IMPORT_FLAG)).toBe("1");
    expect(readSettingsLayer({ layer: "user" }).exists).toBe(false);
  });

  it("fills missing keys from the file under ZEROS_USER_SETTINGS_DIR, keeps database values, and never edits the file", () => {
    const file = path.join(userDir, "settings.toml");
    writeFileSync(
      file,
      '﻿preferences_version = 1\nfuture = "kept"\n[git]\nbranch_prefix_type = "custom"\nbranch_prefix = "file"\nbase_branch = "develop"\n[env]\nTOKEN = "${zeros.secret}"\n[preferences]\nfollow_up_behavior = "steer"\n',
    );
    const before = snapshot(file);
    writeSettingsLayer({ layer: "user" }, { git: { branch_prefix: "database" } });
    expect(importUserSettingsToml()).toEqual({ status: "imported", source: file });
    // A user-layer base branch has no screen (Repository settings write the repository layer): it stays in the file.
    expect(readSettingsLayer({ layer: "user" }).doc).toEqual({
      git: { branch_prefix: "database", branch_prefix_type: "custom" },
      env: { TOKEN: "${zeros.secret}" },
      preferences: { follow_up_behavior: "steer" },
      preferences_version: 1,
      future: "kept",
    });
    expect(flag(USER_SETTINGS_IMPORT_FLAG)).toBe("1");
    expect(snapshot(file)).toEqual(before);
  });

  it("runs once: a key deleted after the import is not refilled", () => {
    writeFileSync(path.join(userDir, "settings.toml"), '[git]\nbranch_prefix = "file"\n');
    importUserSettingsToml();
    writeSettingsLayer({ layer: "user" }, {});
    expect(importUserSettingsToml()).toEqual({ status: "already" });
    expect(readSettingsLayer({ layer: "user" }).exists).toBe(false);
  });

  it("leaves the flag unset for a malformed file and imports it once fixed", () => {
    const file = path.join(userDir, "settings.toml");
    writeFileSync(file, "[git\nremote = ");
    expect(importUserSettingsToml()).toMatchObject({ status: "malformed", source: file });
    expect(flag(USER_SETTINGS_IMPORT_FLAG)).toBeNull();
    expect(readSettingsLayer({ layer: "user" }).exists).toBe(false);
    writeFileSync(file, '[git]\nbranch_prefix = "fixed"\n');
    expect(importUserSettingsToml()).toMatchObject({ status: "imported" });
    expect(readSettingsLayer({ layer: "user" }).doc).toEqual({ git: { branch_prefix: "fixed" } });
  });

  it("commits the flag with the rows", () => {
    writeFileSync(path.join(userDir, "settings.toml"), '[git]\nbranch_prefix = "file"\n');
    importUserSettingsToml();
    const rows = openZerosDb().prepare("SELECT key, scope FROM settings ORDER BY key").all();
    expect(rows).toEqual([
      { key: "git_branch_prefix", scope: "mac" },
      { key: USER_SETTINGS_IMPORT_FLAG, scope: "local" },
    ]);
  });
});

describe("repository settings import", () => {
  it("imports a personal file once, carrying migration notes, without touching the file or Git exclusions", () => {
    const repo = makeRepo("repo");
    const file = path.join(repo, ".zeros/settings.local.toml");
    writeFileSync(file, 'settings_version = 2\nsettings_migration_notes = ["note"]\n[scripts]\nsetup = "make"\n');
    const exclude = path.join(repo, ".git/info/exclude");
    const before = [snapshot(file), readFileSync(exclude, "utf8")];
    expect(importRepoLocalSettingsForRoot(repo)).toEqual({ status: "imported", source: file });
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: repo }).doc).toEqual({
      settings_migration_notes: ["note"],
      scripts: { setup: "make" },
    });
    expect([snapshot(file), readFileSync(exclude, "utf8")]).toEqual(before);
    writeSettingsLayer({ layer: "repo-local", repoRoot: repo }, {});
    expect(importRepoLocalSettingsForRoot(repo)).toEqual({ status: "already" });
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: repo }).exists).toBe(false);
  });

  it("folds supported keys from the retired committed file beneath personal values", () => {
    const repo = makeRepo("repo");
    writeFileSync(path.join(repo, ".zeros/settings.toml"), '[scripts]\nsetup = "shared"\narchive = "clean"\n[env]\nA = "1"\n');
    writeFileSync(path.join(repo, ".zeros/settings.local.toml"), '[scripts]\nsetup = "mine"\n');
    importRepoLocalSettingsForRoot(repo);
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: repo }).doc).toEqual({
      scripts: { setup: "mine", archive: "clean" },
    });
  });

  it("maps a linked worktree to its main checkout", () => {
    const repo = makeRepo("repo");
    writeFileSync(path.join(repo, ".zeros/settings.local.toml"), '[git]\nbase_branch = "develop"\n');
    const worktree = path.join(root, "wt");
    git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
    expect(importRepoLocalSettingsForRoot(worktree)).toMatchObject({ status: "imported" });
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: repo }).doc).toEqual({ git: { base_branch: "develop" } });
  });

  it("keeps database values over the file", () => {
    const repo = makeRepo("repo");
    writeFileSync(path.join(repo, ".zeros/settings.local.toml"), '[git]\nbase_branch = "file"\nremote = "file"\n');
    writeSettingsLayer({ layer: "repo-local", repoRoot: repo }, { git: { base_branch: "db" } });
    importRepoLocalSettingsForRoot(repo);
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: repo }).doc).toEqual({ git: { base_branch: "db", remote: "file" } });
  });

  it("skips a tracked personal file and a symbolic link, as the resolver ignores them today", () => {
    const tracked = makeRepo("tracked");
    writeFileSync(path.join(tracked, ".zeros/settings.local.toml"), '[scripts]\nsetup = "planted"\n');
    git(tracked, "add", "-f", ".zeros/settings.local.toml");
    expect(importRepoLocalSettingsForRoot(tracked)).toMatchObject({ status: "deferred" });
    const linked = makeRepo("linked");
    writeFileSync(path.join(root, "elsewhere.toml"), '[scripts]\nsetup = "planted"\n');
    symlinkSync(path.join(root, "elsewhere.toml"), path.join(linked, ".zeros/settings.local.toml"));
    expect(importRepoLocalSettingsForRoot(linked)).toMatchObject({ status: "deferred" });
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: tracked }).exists).toBe(false);
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: linked }).exists).toBe(false);
  });

  it("does not mark a malformed file imported", () => {
    const repo = makeRepo("repo");
    writeFileSync(path.join(repo, ".zeros/settings.local.toml"), "[scripts\n");
    expect(importRepoLocalSettingsForRoot(repo)).toMatchObject({ status: "malformed" });
    writeFileSync(path.join(repo, ".zeros/settings.local.toml"), '[scripts]\nsetup = "fixed"\n');
    expect(importRepoLocalSettingsForRoot(repo)).toMatchObject({ status: "imported" });
  });
});

describe("workspace settings import", () => {
  it("imports a linked worktree's file by workspace id", () => {
    const repo = makeRepo("repo");
    const worktree = path.join(root, "wt");
    git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
    mkdirSync(path.join(worktree, ".zeros"), { recursive: true });
    writeFileSync(path.join(worktree, ".zeros/settings.toml"), '[design]\ndirectory = "feature-design"\n');
    expect(importWorkspaceLocalSettings({ workspaceKey: "ws-1", checkout: worktree, workspaceId: "ws-1" })).toMatchObject({
      status: "imported",
    });
    expect(readSettingsLayer({ layer: "workspace-local", checkout: worktree, workspaceKey: "ws-1" }).doc).toEqual({
      design: { directory: "feature-design" },
    });
  });

  it("imports an archived workspace's backup when its checkout is gone", () => {
    const backup = workspaceSettingsBackupPath("ws-archived");
    mkdirSync(path.dirname(backup), { recursive: true });
    writeFileSync(backup, '[design]\ndirectory = "archived-design"\n');
    const gone = path.join(root, "gone");
    expect(
      importWorkspaceLocalSettings({ workspaceKey: "ws-archived", checkout: gone, workspaceId: "ws-archived", archived: true }),
    ).toEqual({ status: "imported", source: backup });
    expect(readSettingsLayer({ layer: "workspace-local", checkout: gone, workspaceKey: "ws-archived" }).doc).toEqual({
      design: { directory: "archived-design" },
    });
  });
  it("reads an archived workspace's backup when a folder without its own .git is left at the checkout path", () => {
    const repo = makeRepo("repo");
    writeFileSync(path.join(repo, ".zeros/settings.local.toml"), '[scripts]\nsetup = "repo"\n');
    const leftover = path.join(repo, ".worktrees/archived");
    mkdirSync(leftover, { recursive: true });
    const backup = workspaceSettingsBackupPath("ws-archived");
    mkdirSync(path.dirname(backup), { recursive: true });
    writeFileSync(backup, '[design]\ndirectory = "archived-design"\n');
    expect(
      importWorkspaceLocalSettings({ workspaceKey: "ws-archived", checkout: leftover, workspaceId: "ws-archived", archived: true }),
    ).toEqual({ status: "imported", source: backup });
    expect(readSettingsLayer({ layer: "workspace-local", checkout: leftover, workspaceKey: "ws-archived" }).doc).toEqual({
      design: { directory: "archived-design" },
    });
  });
});

describe("secrets stay out of zeros.db", () => {
  const server =
    '[[mcp.servers]]\nname = "remote"\ntransport = "http"\nurl = "https://example.invalid/mcp"\nheaders = { Authorization = "Bearer literal-header" }\n' +
    '[[mcp.servers]]\nname = "local"\ntransport = "stdio"\ncommand = "tool"\nenv = { TOOL_TOKEN = "literal-server-env" }\n';

  function storedText(): string {
    const db = openZerosDb();
    return JSON.stringify(["settings", "repo_settings", "workspace_settings"].map((table) => db.prepare(`SELECT * FROM ${table}`).all()));
  }

  it("leaves MCP servers and literal env values in the files, importing only vault markers", () => {
    const file = path.join(userDir, "settings.toml");
    writeFileSync(file, `[git]\nbranch_prefix = "file"\n[env]\nAPI_KEY = "literal-env"\nVAULTED = "\${zeros.secret}"\n${server}`);
    const before = snapshot(file);
    expect(importUserSettingsToml()).toEqual({ status: "imported", source: file });
    expect(readSettingsLayer({ layer: "user" }).doc).toEqual({ git: { branch_prefix: "file" }, env: { VAULTED: "${zeros.secret}" } });

    const repo = makeRepo("repo");
    writeFileSync(path.join(repo, ".zeros/settings.local.toml"), `[scripts]\nsetup = "make"\n[env]\nAPI_KEY = "literal-env"\n${server}`);
    expect(importRepoLocalSettingsForRoot(repo)).toMatchObject({ status: "imported" });
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: repo }).doc).toEqual({ scripts: { setup: "make" } });

    const worktree = path.join(root, "wt");
    git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
    mkdirSync(path.join(worktree, ".zeros"), { recursive: true });
    writeFileSync(path.join(worktree, ".zeros/settings.toml"), server);
    expect(importWorkspaceLocalSettings({ workspaceKey: "ws-1", checkout: worktree, workspaceId: "ws-1" })).toMatchObject({
      status: "imported",
    });
    expect(readSettingsLayer({ layer: "workspace-local", checkout: worktree, workspaceKey: "ws-1" }).exists).toBe(false);

    const stored = storedText();
    for (const literal of ["literal-header", "literal-env", "literal-server-env", "Authorization"])
      expect(stored).not.toContain(literal);
    // The source file is untouched, so the later MCP and vault import can still read it under its own marker.
    expect(snapshot(file)).toEqual(before);
  });
});

describe("settings that have no screen yet stay out of zeros.db (D62)", () => {
  it("imports the rest of a file and leaves those settings in it", () => {
    const file = path.join(userDir, "settings.toml");
    writeFileSync(
      file,
      'env_files = [".env"]\ntool_approvals_enabled = true\n[git]\nbranch_prefix = "file"\nbase_branch = "develop"\n[scripts]\nsetup = "make"\n[[design.style_builds]]\noutput = "a.css"\ncommand = "make"\n',
    );
    const before = snapshot(file);
    expect(importUserSettingsToml()).toEqual({ status: "imported", source: file });
    expect(readSettingsLayer({ layer: "user" }).doc).toEqual({ git: { branch_prefix: "file" } });
    expect(snapshot(file)).toEqual(before);

    const repo = makeRepo("repo");
    writeFileSync(path.join(repo, ".zeros/settings.local.toml"), '[scripts]\nsetup = "make"\narchive_required = true\n[prompts]\ncreate_pr = "Short."\n');
    expect(importRepoLocalSettingsForRoot(repo)).toMatchObject({ status: "imported" });
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: repo }).doc).toEqual({ scripts: { setup: "make" } });
  });
});

describe("one-time sweep of every known repository and workspace", () => {
  it("imports hidden repositories, workspace roots and archive backups, then sets the flag in the same commit", () => {
    const hidden = makeRepo("hidden");
    writeFileSync(path.join(hidden, ".zeros/settings.local.toml"), '[scripts]\nsetup = "hidden"\n');
    openZerosDb()
      .prepare("INSERT INTO repos (id, canonical_id, root_path, hidden) VALUES ('proj_h', '11111111-1111-4111-8111-111111111111', ?, 1)")
      .run(hidden);
    const repo = makeRepo("repo");
    writeFileSync(path.join(repo, ".zeros/settings.local.toml"), '[scripts]\nsetup = "repo"\n');
    const worktree = path.join(root, "wt");
    git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
    mkdirSync(path.join(worktree, ".zeros"), { recursive: true });
    writeFileSync(path.join(worktree, ".zeros/settings.toml"), '[design]\ndirectory = "f"\n');
    addWorkspaceRow({ id: "ws-live", repoRoot: repo, path: worktree });
    const backup = workspaceSettingsBackupPath("ws-archived");
    mkdirSync(path.dirname(backup), { recursive: true });
    writeFileSync(backup, '[design]\ndirectory = "cleanup"\n');
    addWorkspaceRow({ id: "ws-archived", repoRoot: repo, path: path.join(root, "gone"), archivedAt: 1 });
    addWorkspaceRow({ id: "ws-cloud", repoRoot: "/home/user/org/repo", path: "/home/user/org/repo", placement: "cloud" });

    const sweep = importAllRepoLocalSettings();
    expect(sweep.status).toBe("complete");
    expect(flag(REPO_LOCAL_SETTINGS_IMPORT_FLAG)).toBe("1");
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: hidden }).doc).toEqual({ scripts: { setup: "hidden" } });
    expect(readSettingsLayer({ layer: "repo-local", repoRoot: repo }).doc).toEqual({ scripts: { setup: "repo" } });
    expect(readSettingsLayer({ layer: "workspace-local", checkout: worktree, workspaceKey: "ws-live" }).doc).toEqual({
      design: { directory: "f" },
    });
    expect(readSettingsLayer({ layer: "workspace-local", checkout: "/x", workspaceKey: "ws-archived" }).doc).toEqual({
      design: { directory: "cleanup" },
    });
    expect(sweep.workspaces.map((w) => w.workspaceKey).sort()).toEqual(["ws-archived", "ws-live"]);
    expect(importAllRepoLocalSettings().status).toBe("already");
  });

  it("leaves the flag unset while any file is malformed", () => {
    const repo = makeRepo("repo");
    writeFileSync(path.join(repo, ".zeros/settings.local.toml"), "[scripts\n");
    openZerosDb()
      .prepare("INSERT INTO repos (id, canonical_id, root_path) VALUES ('proj_r', '11111111-1111-4111-8111-111111111111', ?)")
      .run(repo);
    expect(importAllRepoLocalSettings().status).toBe("incomplete");
    expect(flag(REPO_LOCAL_SETTINGS_IMPORT_FLAG)).toBeNull();
  });
});
