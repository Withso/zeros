import type * as Engine from "@zeros/design-engine/host/git-default-branch";
import { runGit } from "./git-exec";

export const refExists: typeof Engine.refExists = async (repoRoot, ref) => {
  if (!ref || ref.startsWith("-")) return false;
  try {
    await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", ref], { readOnly: true });
    return true;
  } catch {
    return false;
  }
};
