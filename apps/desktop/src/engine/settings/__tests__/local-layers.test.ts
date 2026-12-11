import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openZerosDb, setZerosDbPathForTesting } from "../../db/database";
import {
  importLocalSettingsAtBoot,
  patchLocalLayer,
  publishSettingsSnapshot,
  readLocalLayer,
  resetLocalSettingsLayersForTesting,
} from "../local-layers";
import { opSettingsRead, opSettingsResolve, opSettingsWrite } from "../ops";
import { readSettingsSnapshot, settingsSnapshotPath } from "../snapshot";
import { readSettingsLayer, repoSettingsIdForIdentity, resetSettingsStoreForTesting, withSettingsTransaction } from "../store";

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

function repo(name: string, file?: string): string {
  const root = path.join(dir, name);
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q");
  if (file !== undefined) {
    mkdirSync(path.join(root, ".zeros"), { recursive: true });
    writeFileSync(path.join(root, ".zeros", "settings.local.toml"), file);
  }
  return root;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "zeros-local-layers-")));
  process.env.ZEROS_DATA_DIR = path.join(dir, "data");
  settingsDir("user");
  useDb("db");
});

afterEach(() => {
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

describe("settings in zeros.db", () => {
  it("imports settings.toml once, then neither reads nor rewrites it", () => {
    const file = path.join(process.env.ZEROS_USER_SETTINGS_DIR!, "settings.toml");
    writeFileSync(file, '[git]\nbase_branch = "develop"\n');
    importLocalSettingsAtBoot();
    expect(opSettingsResolve().effective.git).toMatchObject({ base_branch: "develop" });

    writeFileSync(file, '[git]\nbase_branch = "edited-by-hand"\n');
    expect(opSettingsResolve().effective.git).toMatchObject({ base_branch: "develop" });
    opSettingsWrite("user", { git: { base_branch: "release" } });
    expect(opSettingsResolve().effective.git).toMatchObject({ base_branch: "release" });
    expect(readFileSync(file, "utf8")).toBe('[git]\nbase_branch = "edited-by-hand"\n');
    expect(opSettingsRead("user").path).toMatch(/zeros\.db#user$/);
  });

  it("imports a repository first opened after the boot import from its own file (D53)", () => {
    importLocalSettingsAtBoot();
    const root = repo("later", '[scripts]\nsetup = "pnpm install"\n');
    expect(opSettingsResolve(root).effective.scripts).toMatchObject({ setup: "pnpm install" });
    writeFileSync(path.join(root, ".zeros", "settings.local.toml"), '[scripts]\nsetup = "npm ci"\n');
    expect(opSettingsResolve(root).effective.scripts).toMatchObject({ setup: "pnpm install" });
  });

  it("keys repository settings by Git remote and re-links folder-keyed rows when a remote appears (D54)", () => {
    const root = repo("plain");
    opSettingsWrite("repo-local", { scripts: { setup: "make" } }, root);
    const keyed = () =>
      openZerosDb().prepare("SELECT DISTINCT repo_id, identity_key FROM repo_settings WHERE deprecated_at IS NULL").all();
    expect(keyed()).toEqual([{ repo_id: expect.not.stringMatching(/^remote:/), identity_key: null }]);

    git(root, "remote", "add", "origin", "git@github.com:acme/widgets.git");
    expect(opSettingsResolve(root).effective.scripts).toMatchObject({ setup: "make" });
    expect(keyed()).toEqual([
      { repo_id: repoSettingsIdForIdentity("github.com/acme/widgets"), identity_key: "github.com/acme/widgets" },
    ]);

    // Another clone of the same repository, wherever it lives, shares them.
    const clone = repo("elsewhere/widgets-copy");
    git(clone, "remote", "add", "origin", "https://github.com/Acme/widgets.git");
    expect(opSettingsResolve(clone).effective.scripts).toMatchObject({ setup: "make" });
  });

  it("imports from each channel's own settings folder into its own database (D55)", () => {
    writeFileSync(path.join(settingsDir("stable-settings"), "settings.toml"), '[git]\nbase_branch = "stable"\n');
    useDb("stable");
    importLocalSettingsAtBoot();
    expect(opSettingsResolve().effective.git).toMatchObject({ base_branch: "stable" });

    writeFileSync(path.join(settingsDir("beta-settings"), "settings.toml"), '[git]\nbase_branch = "beta"\n');
    useDb("beta");
    importLocalSettingsAtBoot();
    expect(opSettingsResolve().effective.git).toMatchObject({ base_branch: "beta" });
    opSettingsWrite("user", { git: { base_branch: "beta-edit" } });

    process.env.ZEROS_USER_SETTINGS_DIR = path.join(dir, "stable-settings");
    useDb("stable");
    expect(opSettingsResolve().effective.git).toMatchObject({ base_branch: "stable" });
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
