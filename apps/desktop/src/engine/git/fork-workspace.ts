// Fork a Local workspace: a second workspace at the exact commit the first one
// is on, with its uncommitted and new files laid over it as uncommitted
// changes. The first workspace is only read. createWorkspace keeps the journal,
// so a failure, or a quit before the files are laid out, removes the new
// workspace like any other unfinished create.

import { existsSync } from "node:fs";
import path from "node:path";

import { CONTEXT_FOLDER } from "@zeros/protocol/attachment-policy";
import {
  rememberRecognizedDesignDirectories,
  stickyRecognizedDesignDirectories,
} from "../design/recognition-store";
import { driveFolders } from "../drive/folders";
import { contextGraphArchivePaths } from "../files/context-graph";
import { mapBounded } from "./bounded-parallel";
import { allChangesFloor } from "./diff";
import { GitError, isGitError } from "./errors";
import { runGitRead } from "./git-exec";
import { foreignSubmodules } from "./git-programs";
import { getInProgressState } from "./repo";
import { copyFromRepo, pathExists } from "./setup-hooks";
import { getWorkingDirectories, setWorkingDirectories } from "./sparse-checkout";
import { getWorkspaceById } from "./state";
import {
  deleteForkSnapshotRef,
  forkSnapshotRef,
  restoreWorktreeFromSnapshot,
  snapshotWorkingTree,
} from "./turns-git";
import { workspaceViewMode, type CreatedWorkspace, type Workspace } from "./types";
import { addProvisionPaths, createWorkspace, workspaceFilesToCopy, type CreateWorkspaceInput } from "./worktree";

export interface WorkspaceForkRequest {
  workspaceId: string;
  /** Repositories inside the folder the person agreed to leave behind. */
  leaveBehind?: readonly string[];
}

export interface WorkspaceForkCheck {
  /** Git repositories inside the folder, and submodules with changes. Neither comes along. */
  repositories: string[];
}

const LIST = { maxBufferBytes: 256 * 1024 * 1024 };
const COPIES_AT_ONCE = 8;
const CHANGED = ["diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=all"];

async function list(cwd: string, args: string[]): Promise<string[]> {
  return (await runGitRead(cwd, args, LIST)).stdout.split("\0").filter(Boolean);
}

const refuse = (message: string, remediation?: string) =>
  new GitError({ code: "VALIDATION_FAILED", message, ...(remediation ? { remediation } : {}) });

/** A row of this device's own Git workspaces in Code. Cloud keys never have one. */
function forkSource(workspaceId: string): Workspace {
  const source = getWorkspaceById(workspaceId);
  if (!source || source.placement === "cloud") {
    throw new GitError({ code: "WORKSPACE_NOT_FOUND", message: "Only a workspace on this computer can be forked." });
  }
  if (source.archivedAt != null || !existsSync(source.path)) throw refuse("This workspace's folder is not available.");
  if (workspaceViewMode(source) === "design") throw refuse("A Design workspace can't be forked.");
  return source;
}

async function commitAt(source: Workspace): Promise<string> {
  try {
    return (await runGitRead(source.path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).stdout.trim();
  } catch {
    throw refuse("This workspace has no commit yet.", "Commit once, then fork it.");
  }
}

/** The files that are new to the last commit, and the Git repositories inside the folder. Git lists such a repository as
 * one entry that ends in a slash. */
async function newInFolder(root: string) {
  const others = ["ls-files", "--others", "-z"];
  const [visible, context, kept, staged, index] = await Promise.all([
    list(root, [...others, "--exclude-standard"]),
    // The .context folder comes along even where Git ignores it.
    existsSync(path.join(root, CONTEXT_FOLDER)) ? list(root, [...others, "--", `:(literal)${CONTEXT_FOLDER}`]) : [],
    contextGraphArchivePaths(root),
    // Staged files, also those that Git would ignore.
    list(root, [...CHANGED, "--diff-filter=A", "HEAD"]),
    runGitRead(root, ["ls-files", "--stage", "-z"], LIST).then((result) => result.stdout),
  ]);
  const linked = index.split("\0").filter((row) => row.startsWith("160000 ")).map((row) => row.slice(row.indexOf("\t") + 1));
  const submodules = linked.length > 0
    ? [
        // Any row at all: another commit, or files of its own. One that Git can't read may hold some too.
        ...(await list(root, ["status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=no", "--ignore-submodules=none"]).then(
          (rows) => rows.flatMap((row) => /^1 \S\S S\S{3} (?:\S+ ){5}(.+)$/s.exec(row)?.[1] ?? []),
          () => linked,
        )),
        ...foreignSubmodules(root, index),
      ]
    : [];
  const repositories = [...new Set([
    ...[...visible, ...context].filter((entry) => entry.endsWith("/")).map((entry) => entry.slice(0, -1)),
    ...submodules,
  ])].sort();
  const files = [...new Set([
    ...visible,
    ...context.filter((entry) => kept.some((scope) => entry === scope || entry.startsWith(`${scope}/`))),
    ...staged,
  ])].filter((entry) => !entry.endsWith("/") && !repositories.includes(entry));
  return { files, repositories };
}

/** What a fork would leave behind. Throws when the workspace can't be forked as it is. */
async function inspect(workspaceId: string) {
  const source = forkSource(workspaceId);
  const [head, operation, unmerged] = await Promise.all([
    commitAt(source),
    getInProgressState(source.path),
    list(source.path, ["ls-files", "--unmerged", "-z"]),
  ]);
  if (operation) throw refuse(`A ${operation} is in progress in this workspace.`, `Finish or abort the ${operation}, then fork again.`);
  if (unmerged.length > 0)
    throw refuse("This workspace has unresolved conflicts.", "Resolve the conflicts, then fork again.");
  return { source, head, ...(await newInFolder(source.path)) };
}

export async function checkWorkspaceFork(workspaceId: string): Promise<WorkspaceForkCheck> {
  return { repositories: (await inspect(workspaceId)).repositories };
}

/** Files that a Git filter stores in another form, such as large or encrypted ones, and that nobody changed. Zeros' Git
 * runs no filters, so it would save each as it reads here and then show it as a change. They arrive as Git stores them,
 * as in any new workspace. */
async function unchangedFilteredFiles(root: string): Promise<string[]> {
  const filtered = await list(root, ["ls-files", "-z", "--", ":(exclude,attr:!filter)"]);
  if (filtered.length === 0) return [];
  const changed = new Set(await list(root, [...CHANGED, "HEAD"]));
  return filtered.filter((file) => !changed.has(file));
}

/** The ignored files that Files to copy covers, such as .env.local, as this workspace has them now. */
async function copyFilesToCopy(from: string, to: string, files: readonly string[]): Promise<void> {
  let failure: unknown;
  await mapBounded(files, COPIES_AT_ONCE, async (file) => {
    // Deleted here, or already in place with the rest.
    if (failure || !pathExists(path.join(from, file)) || pathExists(path.join(to, file))) return;
    try {
      await copyFromRepo(from, to, file, { rejectNestedGitCheckout: true });
    } catch (error) {
      // Thrown once every copy has settled, so none writes into a folder that is being removed.
      if (!isGitError(error)) failure ??= error;
      // A link out of the folder, or a repository inside it: no new workspace gets those.
      else console.warn(`[worktree] files-to-copy: skipped "${file}": ${error.message}`);
    }
  });
  if (failure) throw copyFailure(failure, from, to);
}

function copyFailure(cause: unknown, ...roots: string[]): GitError {
  // Git's own line, or the system's, says more than which command failed, such as a full disk.
  const stderr = isGitError(cause) && typeof cause.context?.stderr === "string" ? cause.context.stderr : "";
  const said = /^(?:fatal|error): (.+)$/m.exec(stderr)?.[1] ?? (cause instanceof Error && !isGitError(cause) ? cause.message : null);
  // Paths as in the workspace. A copy names the same file twice, so once is enough.
  const reason = roots.reduce((text, root) => text?.replaceAll(root + path.sep, "") ?? null, said)?.replace(/ -> '.*'$/, "");
  return new GitError({
    code: "STASH_FAILED",
    message: `This workspace's files couldn't be copied${reason ? `: ${reason}` : "."}`,
    remediation: "This workspace wasn't changed. Try again.",
    cause,
  });
}

export async function forkWorkspace(input: CreateWorkspaceInput, fork: WorkspaceForkRequest): Promise<CreatedWorkspace> {
  const { source, head, files, repositories } = await inspect(fork.workspaceId);
  if (path.resolve(input.repoRoot) !== path.resolve(source.repoRoot)) throw refuse("A fork stays in the same repository.");
  const unasked = repositories.filter((name) => !fork.leaveBehind?.includes(name));
  if (unasked.length > 0)
    throw refuse(`This workspace has a separate Git repository inside that isn't copied: ${unasked.slice(0, 3).join(", ")}`, "Fork again to go on without it.");

  const origin = await allChangesFloor(source);
  const originIsCommit = await runGitRead(source.path, ["merge-base", "--is-ancestor", origin, head]).then(() => true, () => false);
  let snapshot: string | null = null;
  let filesToCopy: string[] = [];
  const created = await createWorkspace(input, {
    exactBaseCommit: head,
    ownFilesToCopy: true,
    baseBranch: source.baseBranch,
    ...(originIsCommit ? { branchOrigin: origin } : {}),
    async capture({ workspaceId }) {
      let failure: unknown;
      snapshot = await snapshotWorkingTree(source.path, forkSnapshotRef(workspaceId), {
        parent: head,
        keepContext: true,
        storedDrive: await driveFolders()?.open(source.id, source.path, { archive: true, removing: true }) || undefined,
        newFiles: files,
        unchangedPaths: await unchangedFilteredFiles(source.path),
        onError: (error) => { failure = error; },
      });
      if (!snapshot) throw copyFailure(failure, source.path);
      if (input.runRepoScripts !== false) filesToCopy = await workspaceFilesToCopy(source);
      // The files belong on the commit they were saved from.
      if ((await commitAt(source)) !== head) throw refuse("This workspace moved to another commit meanwhile.", "Fork again.");
    },
    async provision({ workspaceId, repoRoot, workspacePath }) {
      let failure: unknown;
      if (!snapshot || !(await restoreWorktreeFromSnapshot(workspacePath, snapshot, (error) => { failure = error; }))) throw copyFailure(failure, workspacePath);
      await deleteForkSnapshotRef(repoRoot, workspaceId);
      // Archive saves an ignored file only when it knows the workspace was given it. So far these came staged; .context has its own rule.
      const ignored = await list(workspacePath, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", `:(exclude,literal)${CONTEXT_FOLDER}`]);
      await copyFilesToCopy(source.path, workspacePath, filesToCopy);
      addProvisionPaths(workspaceId, [...ignored, ...filesToCopy]);
      const folders = await getWorkingDirectories(source.path);
      if (folders.sparse && folders.supported) {
        // Only a narrower view of the same files: worth a line in the log, not the whole fork.
        await setWorkingDirectories(workspacePath, folders.included)
          .catch((error) => console.warn(`[worktree] ${workspaceId} shows every folder of the fork:`, error));
      }
      await rememberRecognizedDesignDirectories(workspacePath, await stickyRecognizedDesignDirectories(source.path));
    },
  });
  await driveFolders()?.open(created.workspaceId, created.path, { restore: true });
  return created;
}
