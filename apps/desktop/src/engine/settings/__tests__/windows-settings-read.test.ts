import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveDesignDirectoryPointerState } from "../../design/directory";
import { readBoundedUtf8FileSync } from "../../files/bounded-read-sync";
import { setStateRootForTesting } from "../../git/state";
import { managedSettingsPath, readSettingsFile } from "../files";
import { opSettingsResolve } from "../ops";
import { setupFreshSettingsDb } from "./helpers/fresh-settings-db";

setupFreshSettingsDb();

const realPlatform = process.platform;

let root: string;
let repo: string;
let workspace: string;

beforeEach(() => {
  root = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "zeros-windows-settings-"));
  repo = path.join(root, "repo");
  workspace = path.join(root, "workspace");
  mkdirSync(repo);
  process.env.ZEROS_USER_SETTINGS_DIR = path.join(root, "user");
  setStateRootForTesting(path.join(root, "state"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "init");
  git("worktree", "add", "-q", "--detach", workspace);
});

afterEach(() => {
  vi.unstubAllGlobals();
  setStateRootForTesting(null);
  delete process.env.ZEROS_USER_SETTINGS_DIR;
  rmSync(root, { recursive: true, force: true });
});

// zeros.db is opened first: the native SQLite binding is chosen by the real platform.
const onWindows = () => {
  opSettingsResolve(repo);
  vi.stubGlobal("process", { ...process, platform: "win32" });
};

it("treats missing settings files as absent on Windows, so Design stays valid without settings", async () => {
  onWindows();
  expect(opSettingsResolve(repo).warnings).toEqual([]);
  expect(opSettingsResolve(workspace, repo).warnings).toEqual([]);
  const pointer = await resolveDesignDirectoryPointerState({ repoRoot: repo, workspacePath: workspace });
  expect({ configured: pointer.configured, valid: pointer.valid, error: pointer.error }).toEqual({ configured: false, valid: true, error: undefined });
});

it("reads a Windows settings file and refuses one reached through a link", () => {
  onWindows();
  const user = path.join(root, "user");
  mkdirSync(user);
  writeFileSync(managedSettingsPath(), "[design]\ndirectory = \"Zeros Design\"\n");
  expect(readSettingsFile(managedSettingsPath())).toMatchObject({ exists: true, doc: { design: { directory: "Zeros Design" } } });
  expect(readSettingsFile(managedSettingsPath()).error).toBeUndefined();

  const elsewhere = path.join(root, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(path.join(elsewhere, "settings.toml"), "[design]\ndirectory = \"Other\"\n");
  symlinkSync(elsewhere, path.join(root, "linked-folder"), "junction");
  const links = [path.join(root, "linked-folder", "settings.toml")];
  // Windows creates a file symlink only for an administrator or in Developer Mode; a junction needs neither.
  try {
    symlinkSync(path.join(elsewhere, "settings.toml"), path.join(user, "linked.toml"), "file");
    links.push(path.join(user, "linked.toml"));
  } catch (error) {
    if (realPlatform !== "win32") throw error;
  }
  for (const linked of links) {
    expect(() => readBoundedUtf8FileSync(linked, 1024, { noFollow: true })).toThrow(expect.objectContaining({ code: "ELOOP" }));
    expect(readSettingsFile(linked)).toMatchObject({ exists: true, doc: {} });
    expect(readSettingsFile(linked).error).toBeTruthy();
  }
});
