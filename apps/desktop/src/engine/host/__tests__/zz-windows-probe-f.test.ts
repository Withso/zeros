// PROBE ONLY (not for merge). Prints facts as F-PROBE lines; never fails on what it finds.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, it } from "vitest";
import { resolveDesignDirectoryPointerState } from "../../design/directory";
import { openBoundedFileSync } from "../../files/bounded-read-sync";
import { setStateRootForTesting } from "../../git/state";
import { managedSettingsPath, repoLocalSettingsPath, repoSettingsPath, userSettingsDir } from "../../settings/files";
import { opSettingsResolve } from "../../settings/ops";
import { git, tempDir } from "./host-process-fixtures";

const temps: string[] = [];
function redact(text: string): string {
  let out = text;
  for (const t of temps) out = out.split(t).join("<temp>");
  out = out.split(os.tmpdir()).join("<temp>").split(os.homedir()).join("<home>");
  const user = os.userInfo().username;
  return user ? out.split(user).join("<user>") : out;
}
const report = (name: string, value: unknown) => console.log("F-PROBE " + name + " " + redact(JSON.stringify(value)));
const errorOf = (error: unknown) => ({ code: (error as NodeJS.ErrnoException).code ?? null, message: String((error as Error).message ?? error) });

afterAll(() => { setStateRootForTesting(null); delete process.env.ZEROS_USER_SETTINGS_DIR; });

it("design: settings warnings and the Design pointer for a desktop-style checkout", async () => {
  const t = tempDir("zh-probe-");
  temps.push(t, fs.realpathSync.native(t));
  setStateRootForTesting(path.join(t, "state"));
  // The tester's own settings stay out of the probe.
  process.env.ZEROS_USER_SETTINGS_DIR = path.join(t, "user");
  const repo = path.join(t, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "x");
  const wt = path.join(t, "wt");
  git(repo, "worktree", "add", "-q", "--detach", wt);
  const settings = userSettingsDir();
  report("files", {
    userSettingsDir: fs.existsSync(settings), userSettings: fs.existsSync(path.join(settings, "settings.toml")),
    managed: fs.existsSync(managedSettingsPath()), project: fs.existsSync(repoSettingsPath(repo)), projectLocal: fs.existsSync(repoLocalSettingsPath(repo)),
  });
  report("repo-warnings", opSettingsResolve(repo).warnings);
  report("workspace-warnings", opSettingsResolve(wt, repo).warnings);
  for (const [name, opts] of [["repo-pointer", { repoRoot: repo }], ["workspace-pointer", { repoRoot: repo, workspacePath: wt }]] as const) {
    const state = await resolveDesignDirectoryPointerState(opts);
    report(name, { directory: state.directory, configured: state.configured, valid: state.valid, error: state.error ?? null });
  }
}, 120_000);

it("links: what lstat reports for a junction and a file symlink, and whether the bounded open refuses them", () => {
  const t = tempDir("zh-links-");
  temps.push(t, fs.realpathSync.native(t));
  const target = path.join(t, "target");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "settings.toml"), "a = 1\n");
  const result: Record<string, unknown> = {};
  try {
    fs.symlinkSync(target, path.join(t, "junction"), "junction");
    result.junctionIsLink = fs.lstatSync(path.join(t, "junction")).isSymbolicLink();
    try { fs.closeSync(openBoundedFileSync(path.join(t, "junction", "settings.toml"))); result.junctionOpen = "opened"; } catch (error) { result.junctionOpen = errorOf(error); }
  } catch (error) { result.junction = errorOf(error); }
  try {
    fs.symlinkSync(path.join(target, "settings.toml"), path.join(t, "file-link.toml"), "file");
    result.fileLinkIsLink = fs.lstatSync(path.join(t, "file-link.toml")).isSymbolicLink();
    try { fs.closeSync(openBoundedFileSync(path.join(t, "file-link.toml"))); result.fileLinkOpen = "opened"; } catch (error) { result.fileLinkOpen = errorOf(error); }
  } catch (error) { result.fileLink = errorOf(error); }
  try { fs.closeSync(openBoundedFileSync(path.join(target, "settings.toml"))); result.plainOpen = "opened"; } catch (error) { result.plainOpen = errorOf(error); }
  try { openBoundedFileSync(path.join(target, "missing.toml")); result.missingOpen = "opened"; } catch (error) { result.missingOpen = errorOf(error); }
  result.tmpdirShort = /~\d/.test(os.tmpdir());
  report("links", result);
});

it("handles: renaming a folder while one of its files is open, then after closing it", () => {
  const t = tempDir("zh-handle-");
  temps.push(t, fs.realpathSync.native(t));
  const folder = path.join(t, "checkout");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "README.md"), "x\n");
  const result: Record<string, unknown> = {};
  for (const [name, flags] of [["writeOnly", fs.constants.O_WRONLY], ["readOnly", fs.constants.O_RDONLY]] as const) {
    const fd = fs.openSync(path.join(folder, "README.md"), flags);
    try {
      try { fs.renameSync(folder, folder + "-moved"); fs.renameSync(folder + "-moved", folder); result[name + "WhileOpen"] = "renamed"; } catch (error) { result[name + "WhileOpen"] = errorOf(error).code; }
    } finally { fs.closeSync(fd); }
    try { fs.renameSync(folder, folder + "-moved"); fs.renameSync(folder + "-moved", folder); result[name + "AfterClose"] = "renamed"; } catch (error) { result[name + "AfterClose"] = errorOf(error).code; }
  }
  report("handles", result);
});
