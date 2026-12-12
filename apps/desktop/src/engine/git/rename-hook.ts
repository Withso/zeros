// Background-rename hook.
//
// With Settings › Git "Name branches after the task" on, the renderer calls
// workspace.proposeBranchName with a workspace's first prompt. We derive a
// semantic branch name from the prompt heuristically, rename the branch on
// disk, and mark workspace_meta so subsequent prompts don't trigger another
// rename.
//
// Only the numbered placeholder (`<prefix>/w-<n>`) is ever renamed, and never
// once the branch has been pushed or has a pull request: a branch other people
// or GitHub already know by name keeps it. A manual rename also keeps its name.
//
// This is a "best-effort" feature — if the prompt produces no useful keywords
// we leave the numbered name in place.

import { workspaceNumberLabel } from "@zeros/protocol/local-orchestration";
import { GitError } from "./errors";
import { branchDisplayName, deriveBranchNameFromPrompt } from "./naming";
import { renameBranch } from "./branch";
import { runGitRead } from "./git-exec";
import {
  getWorkspaceById,
  getWorkspaceMeta,
  setWorkspaceMeta,
} from "./state";

const META_KEY_RENAMED_AT = "branch_renamed_at";

export interface ProposeBranchRenameOptions {
  workspaceId: string;
  /** The user's first message to the agent. Free-form text. */
  prompt: string;
}

export interface ProposeBranchRenameResult {
  /** True if a rename actually happened. False means: either the
   *  workspace was already renamed (idempotence) or no useful name
   *  could be derived from the prompt. */
  renamed: boolean;
  /** The branch name after this call. Either the new one or the
   *  pre-existing one — always reflects current on-disk state. */
  branch: string;
  /** When renamed=false, explains *why*. `not-placeholder`: the branch is no
   *  longer the workspace's numbered name (renamed by hand, or continued from
   *  an existing branch). `published`: pushed or has a pull request. `taken`:
   *  the derived name is already a local or remote-tracking branch. */
  reason?: ProposeBranchRenameSkip;
}

export type ProposeBranchRenameSkip =
  | "already-renamed"
  | "no-keywords"
  | "validation-failed"
  | "not-placeholder"
  | "published"
  | "taken";

/** Try to derive a semantic name from the user's first prompt and
 *  rename the workspace branch to it. Idempotent — running twice on
 *  the same workspace is a no-op. */
export async function proposeBranchRename(
  opts: ProposeBranchRenameOptions,
): Promise<ProposeBranchRenameResult> {
  const ws = getWorkspaceById(opts.workspaceId);
  if (!ws) {
    throw new GitError({
      code: "WORKSPACE_NOT_FOUND",
      message: `Workspace ${opts.workspaceId} not found`,
    });
  }

  const alreadyAt = getWorkspaceMeta(opts.workspaceId, META_KEY_RENAMED_AT);
  if (alreadyAt) {
    return {
      renamed: false,
      branch: ws.branch,
      reason: "already-renamed",
    };
  }

  if (ws.number == null || branchDisplayName(ws.branch) !== workspaceNumberLabel(ws.number)) {
    return { renamed: false, branch: ws.branch, reason: "not-placeholder" };
  }
  if (ws.prNumber != null || (await isPublished(ws.path, ws.branch))) {
    return { renamed: false, branch: ws.branch, reason: "published" };
  }

  const derived = deriveBranchNameFromPrompt(opts.prompt);
  if (!derived) {
    return {
      renamed: false,
      branch: ws.branch,
      reason: "no-keywords",
    };
  }

  // If the derived name happens to match the existing branch (after stripping
  // whatever prefix it carries), there's nothing to do. Mark renamed so we
  // don't retry. branchDisplayName, not a literal "zeros/" strip: Settings →
  // Git makes the prefix a choice, so a `jordan/Cream` workspace would
  // otherwise never compare equal and would re-rename on every check.
  const currentSlug = branchDisplayName(ws.branch);
  if (currentSlug === derived) {
    setWorkspaceMeta(
      opts.workspaceId,
      META_KEY_RENAMED_AT,
      String(Date.now()),
    );
    return { renamed: false, branch: ws.branch, reason: "already-renamed" };
  }

  const prefix = ws.branch.slice(0, ws.branch.lastIndexOf("/") + 1);
  if (await isKnownBranch(ws.path, `${prefix}${derived}`)) {
    return { renamed: false, branch: ws.branch, reason: "taken" };
  }

  try {
    await renameBranch({
      workspaceId: opts.workspaceId,
      newName: derived,
      expectedBranch: ws.branch,
    });
  } catch (err) {
    if (err instanceof GitError && err.code === "VALIDATION_FAILED") {
      return { renamed: false, branch: ws.branch, reason: "validation-failed" };
    }
    throw err;
  }
  setWorkspaceMeta(opts.workspaceId, META_KEY_RENAMED_AT, String(Date.now()));
  // Read the row back rather than re-deriving `zeros/${derived}`: renameBranch
  // preserves the workspace's OWN prefix, which is no longer guaranteed to be
  // `zeros/`. Reporting a branch that doesn't exist would strand the caller.
  const renamed = getWorkspaceById(opts.workspaceId);
  return { renamed: true, branch: renamed?.branch ?? ws.branch };
}

async function remotes(cwd: string): Promise<string[]> {
  const { stdout } = await runGitRead(cwd, ["remote"]);
  return stdout.split("\n").map((line) => line.trim()).filter(Boolean);
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  try {
    await runGitRead(cwd, ["show-ref", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

/** Pushed, as far as this checkout knows: an upstream is configured, or a
 *  remote-tracking ref of the same name exists (a push without `-u`). */
async function isPublished(cwd: string, branch: string): Promise<boolean> {
  try {
    const { stdout } = await runGitRead(cwd, ["config", "--get", `branch.${branch}.remote`]);
    if (stdout.trim()) return true;
  } catch {
    // `git config --get` exits 1 when the key is absent.
  }
  for (const remote of await remotes(cwd)) {
    if (await refExists(cwd, `refs/remotes/${remote}/${branch}`)) return true;
  }
  return false;
}

/** A rename onto an existing local branch fails, and onto a known remote
 *  branch would later push into somebody else's work. */
async function isKnownBranch(cwd: string, branch: string): Promise<boolean> {
  if (await refExists(cwd, `refs/heads/${branch}`)) return true;
  for (const remote of await remotes(cwd)) {
    if (await refExists(cwd, `refs/remotes/${remote}/${branch}`)) return true;
  }
  return false;
}
