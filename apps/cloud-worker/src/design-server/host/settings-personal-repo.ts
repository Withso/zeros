import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type * as Engine from "@zeros/design-engine/host/settings-personal-repo";
import { runGitProbeSync } from "./git-exec";

// A VM checkout is a clone, never a linked worktree: it is its own personal root.
export const personalRepoRoot: typeof Engine.personalRepoRoot = root => path.resolve(root);

/** Keep Design's private folders out of Git through the clone's own exclude file; the checkout's files are untouched. */
export const ensureLocalSettingsIgnored: typeof Engine.ensureLocalSettingsIgnored = (repoRoot, relative = ".zeros/settings.local.toml") => {
  const gitDir = runGitProbeSync(repoRoot, "rev_parse", ["rev-parse", "--absolute-git-dir"]).trim();
  const exclude = path.join(gitDir, "info", "exclude");
  let current = "";
  try { current = readFileSync(exclude, "utf8"); } catch { /* No exclude file yet. */ }
  const pattern = `/${relative}`;
  if (current.split("\n").includes(pattern)) return;
  mkdirSync(path.dirname(exclude), { recursive: true });
  appendFileSync(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}${pattern}\n`);
};
