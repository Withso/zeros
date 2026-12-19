import * as fs from "node:fs";
import * as path from "node:path";
import { it } from "vitest";
import { resolveDesignDirectoryPointerState } from "../../design/directory";
import { hasInvalidDesignSettings } from "../../design/directory-path";
import { setStateRootForTesting } from "../../git/state";
import { managedSettingsPath, repoLocalSettingsPath, repoSettingsPath, userSettingsDir } from "../../settings/files";
import { opSettingsResolve } from "../../settings/ops";
import { git, tempDir } from "./host-process-fixtures";

/** A warning without its paths or values: the setting key it names and the kinds of problem it states. */
function shape(warning: string) {
  const key = /\b([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+):/i.exec(warning)?.[1] ?? null;
  const kinds = ["file is malformed", "is tracked by Git", "design:", "must be", "not a", "unknown", "outside", "symlink", "link",
    "absolute", "relative", "refus", "invalid", "missing", "case", "short name", "junction", "reserved", "drive"]
    .filter(kind => warning.toLowerCase().includes(kind.toLowerCase()));
  return { key, kinds, designInvalid: hasInvalidDesignSettings([warning]), length: warning.length };
}

it("prints why the Design pointer is invalid for a desktop-style checkout", async () => {
  const t = tempDir("zh-probe-");
  setStateRootForTesting(path.join(t, "state"));
  const repo = path.join(t, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "x");
  const wt = path.join(t, "wt");
  git(repo, "worktree", "add", "-q", "--detach", wt);
  const settings = userSettingsDir();
  const pointer = async (opts: { repoRoot: string; workspacePath?: string }) => {
    const state = await resolveDesignDirectoryPointerState(opts);
    return { directory: state.directory, configured: state.configured, valid: state.valid, hasError: state.error !== undefined,
      ...(state.error ? { error: shape(state.error) } : {}) };
  };
  const resolved = (root: string, main?: string) => {
    const result = opSettingsResolve(root, main);
    return { warnings: result.warnings.map(shape), designSources: Object.keys(result.sources).filter(key => key.startsWith("design")) };
  };
  const report = {
    platform: process.platform,
    files: {
      userSettingsDir: fs.existsSync(settings), userSettings: fs.existsSync(path.join(settings, "settings.toml")),
      managed: fs.existsSync(managedSettingsPath()), project: fs.existsSync(repoSettingsPath(repo)),
      projectLocal: fs.existsSync(repoLocalSettingsPath(repo)),
    },
    repoOnly: { resolve: resolved(repo), pointer: await pointer({ repoRoot: repo }) },
    workspace: { resolve: resolved(wt, repo), pointer: await pointer({ repoRoot: repo, workspacePath: wt }) },
  };
  setStateRootForTesting(null);
  // Fails on purpose so the report shows in any reporter.
  throw new Error("PROBE " + JSON.stringify(report));
}, 120_000);
