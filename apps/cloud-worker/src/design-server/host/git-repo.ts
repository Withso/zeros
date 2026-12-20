import { stat } from "node:fs/promises";
import path from "node:path";
import type * as Engine from "@zeros/design-engine/host/git-repo";
import { resolveGitdir } from "../git-dir";

export const getInProgressState: typeof Engine.getInProgressState = async worktreePath => {
  const gitdir = await resolveGitdir(worktreePath);
  const probes = [["merge", "MERGE_HEAD"], ["rebase", "rebase-apply"], ["rebase", "rebase-merge"], ["cherry-pick", "CHERRY_PICK_HEAD"], ["revert", "REVERT_HEAD"]] as const;
  for (const [kind, name] of probes) {
    try { await stat(path.join(gitdir, name)); return kind; } catch { /* Not in progress. */ }
  }
  return null;
};
