import * as fs from "node:fs";
import * as path from "node:path";
import { it } from "vitest";
import { resolveDesignDirectoryPointerState } from "../../design/directory";
import { setStateRootForTesting } from "../../git/state";
import { userSettingsDir } from "../../settings/files";
import { git, tempDir } from "./host-process-fixtures";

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
  const report = {
    settingsDirExists: fs.existsSync(settings), settingsFileExists: fs.existsSync(path.join(settings, "settings.toml")),
    repoOnly: await resolveDesignDirectoryPointerState({ repoRoot: repo }),
    workspace: await resolveDesignDirectoryPointerState({ repoRoot: repo, workspacePath: wt }),
  };
  setStateRootForTesting(null);
  // Fails on purpose so the report shows in any reporter.
  throw new Error("PROBE " + JSON.stringify(report));
}, 120_000);
