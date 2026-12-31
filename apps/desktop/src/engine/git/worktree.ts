// Worktree lifecycle — create, list, get, archive, restore, delete.
//
// The contract is "engine-pure": every function takes plain JSON args
// and returns plain JSON. Callers reach these over the engine bridge
// (WorkspaceService { op, params }), which validates inputs and forwards.
// This makes the engine module trivial to unit-test against a tmpdir repo.

import { localWorkspaceOrigins } from "../db/local-orchestration";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, renameSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  lstat,
} from "node:fs/promises";
import path from "node:path";
import { driveFolders } from "../drive/folders";
import { archiveContext, bringContextBack, deleteArchivedContext } from "../files/archived-contexts";
import { ArchiveInspection } from "./archive-loss";
import { abandonArchive, archiveHash, followArchiveQuestion, forgetArchiveScript, prepareArchive } from "./archive-script-question";
import { removalChangeCount } from "./diff";
import { writeGitTemporaryFile } from "./git-temporary";

import { GitError, isGitError } from "./errors";
import { localWorkspaceCreationError } from "./local-workspace-policy";
import {
  DESIGN_METADATA_PROTECTED_PATHS,
  registeredDesignDirectories,
} from "../design/metadata";
import { recoverDesignStorageForArchive } from "../design/document";
import {
  assertSafeGitRef,
  runGit as runGitCommand,
  type RunGitOptions,
} from "./git-exec";
import {
  readWorktreeGitMetadata,
  runWorktreeRegistryMutation,
  withWorktreeRegistryLock,
} from "./worktree-registry";
import { clearLeftIndexLocks, makingCheckout, refreshIndexLater, stopIndexRefresh } from "./index-refresh";
import { isConflictEntry, parsePorcelainZ } from "./porcelain";
import {
  allocatedNameSuffix,
  branchDisplayName,
  branchPrefixFor,
  DEFAULT_BRANCH_PREFIX,
  generateWorkspaceId,
  isValidBranchName,
  joinBranchPrefix,
  normalizeBranchPrefix,
  pickFreeColourName,
  pickFreeWorkspaceNumberName,
} from "./naming";
import { reserveWorkspaceNumber } from "../db/workspace-numbers";
import { cachedGithubLogin, canDeletePublishedBranch } from "./github";
import { emptyPushDestination } from "./first-push";
import { copyWorkspacePushTarget, setWorkspacePushTarget, workspacePushTarget } from "./push-target";
import { isRepo, readOriginUrl, repoSlugFromOriginUrl } from "./repo";
import {
  beginWorkspaceLifecycle,
  branchConflict,
  checkBranchReservation,
  writeWorkspaceBranch,
  clearWorkspaceLifecycle,
  deleteWorkspaceRow,
  finishWorkspaceLifecycle,
  getWorkspaceByCanonicalId,
  getWorkspaceById,
  getWorkspaceByBranch,
  listWorkspaceBranches,
  getWorkspaceByPath,
  getWorkspaceLifecycle,
  getWorkspaceMeta,
  SETUP_RESTORE_KEY,
  listWorkspaceIdsWithMeta,
  setWorkspaceMeta,
  insertWorkspaceWithLifecycle,
  listWorkspaceLifecycles,
  refreshWorktreeSeed,
  writeWorktreeSeed,
  removeWorktreeSeed,
  sealWorkspaceArchiveCheckpoint,
  setWorkspaceRecoveryFailures,
  workspaceRecoveryFailures,
  listWorkspaces as listWorkspacesFromDb,
  type WorkspaceLifecycleJournal,
  type WorkspaceLifecycleOperation,
  type WorkspaceLifecyclePhase,
  updateWorkspaceLifecycleDetails,
  updateWorkspaceLifecyclePhase,
  updateWorkspace,
  worktreesRoot,
  legacyWorktreesRoot,
  hasManagedWorkspaceLocation,
  LOCATED_WORKSPACE_PATH,
  WORKSPACE_OWNERSHIP_META_KEY,
} from "./state";
import {
  ensureDesignDocumentInitialized,
  fenceWorkspaceDesignDirectoryIfPresent,
} from "./design-mode";
import { resolveDesignDirectoryForEnter } from "../design/directory";
import { rememberRecognizedDesignDirectories } from "../design/recognition-store";
import {
  unfenceDesignDirectory,
  unlockLegacyDesignWorkspaceLock,
} from "../design/workspace-lock";
import {
  runSetupHooks,
  runInlineScript,
  resolveSetupCommand,
  copyFromRepo,
  pathExists,
} from "./setup-hooks";
import { resolveFilesToCopy, resolvePatternSource } from "./files-to-copy";
import { contextGraphArchivePaths } from "../files/context-graph";
import { resolveArchiveScript, resolveRepoScript } from "../settings/repo-scripts";
import { opSettingsResolve } from "../settings/ops";
import { validateWorkspacesPath } from "../settings/workspaces-path";
import { assertHostWorkspacePath, hostWorkspacesRoot } from "./host-git-environment";
import { resolveRepoGit } from "../settings/repo-git";
import {
  personalWorkspaceRoot,
  workspaceSettingsPath,
} from "../settings/personal-repo";
import {
  backupWorkspaceSettings,
  restoreWorkspaceSettings,
  deleteWorkspaceWithSettings,
} from "../settings/workspace-settings-backup";
import { openZerosDb } from "../db/database";
import { withSettingsTransaction } from "../settings/store";
import { canonicalRepoRoot, workspaceRepoSlug, freeRepoSlug, registeredRemovalRoot, moveRepoRoot, projectForRoot, isKnownRepoRoot, listKnownRepoRoots, listRemovedRepoRoots } from "../db/projects";
import { getChat, rebindChatsFolder } from "../db/chats";
import { deleteChatIfUnused, deleteReviewComments, hideChatsForErasure, workspaceChats } from "../db/chat-deletion";
import {
  detectRemoteDefaultBranch,
  downloadDefaultBase,
  waitForBase,
  type BaseDownload,
  refExists,
  repoHasRemote, remoteAddress,
} from "./default-branch";
import { withGitActivity, cleanTemporaryPacks } from "./temporary-packs";
import { rememberBaseRefresh } from "./workspace-base-refresh";
import { withStashLock } from "./stash-lock";
import {
  prepareWorktreeDirectoryEviction,
  type PreparedDirectoryEviction,
} from "./cleanup";
import {
  archiveSnapshotRef,
  applyArchiveSnapshotOntoCurrent,
  snapshotWorkingTree,
  restoreWorktreeFromSnapshot,
  deleteArchiveSnapshotRef,
  deleteForkSnapshotRef,
  type SnapshotTimings,
} from "./turns-git";
import { listTurnsForWorkspace } from "../db/turns";
import type {
  ArchiveOptions,
  WorkspaceCleanupMode,
  ArchiveResult,
  CreatedWorkspace,
  CreateWorkspaceOptions,
  DeleteOptions,
  RestoreResult,
  Workspace,
  WorkspaceKind,
  WorkspaceStatus,
} from "./types";
import type { RepoTaskBoundaryFactory } from "../agents/containment/types";

const PROVISION_PATHS_META_KEY = "create.provision-paths.v1";
/** Host-internal: which accepted remote operation created this workspace. */
export const HOST_OPERATION_META_KEY = "host.create-operation.v1";
const WORKTREE_REMOVE_TIMEOUT_MS = 30_000;
const LEGACY_ATTACHMENT_ARCHIVE_PATHS = [
  ".context/.gitignore",
  ".context/attachments",
] as const;

function pendingArchiveSnapshotRef(workspaceId: string): string {
  return archiveSnapshotRef(workspaceId).replace(
    "refs/zeros/archive/",
    "refs/zeros/archive-pending/",
  );
}

async function publishArchiveSnapshot(
  ws: Workspace,
  snapshot: string | null,
): Promise<void> {
  if (!snapshot) return;
  await runGit(ws.repoRoot, [
    "update-ref",
    archiveSnapshotRef(ws.id),
    snapshot,
  ]);
  // A failure here only retains one extra recovery pin; publication succeeded.
  await runGit(ws.repoRoot, [
    "update-ref",
    "-d",
    pendingArchiveSnapshotRef(ws.id),
    snapshot,
  ]).catch(() => {});
}

/** A repo with no commits (unborn HEAD — e.g. freshly `git init`'d) can't host
 *  a worktree: there's no base commit to fork from, and resolveWorktreeBase
 *  would otherwise die with a cryptic `rev-parse --abbrev-ref HEAD failed`.
 *  Shared by prepare + create so the two phases can't drift on the wording the
 *  renderer surfaces. The Changes tab's "Initialize Git" makes the initial
 *  commit (initRepoInPlace), after which create works. */
const NO_COMMITS_MESSAGE =
  "this repository has no commits yet — open the Changes tab and click Initialize Git (it makes an initial commit), then create a workspace.";

function isAdoptedWorkspace(workspaceId: string): boolean {
  return (
    getWorkspaceMeta(workspaceId, WORKSPACE_OWNERSHIP_META_KEY) === "adopted"
  );
}

/** Record paths that were actually PROVISIONED into a workspace (explicit
 *  copy/symlink paths at create, plus every files-to-copy seed that landed),
 *  merged into the durable per-workspace list archive force-adds.
 *
 *  Archive can't re-derive this from today's patterns: `.worktreeinclude` is
 *  committed and editable, so a pattern removed a week after the workspace was
 *  created leaves a real, agent-edited file that no current pattern matches —
 *  `git add -A` skips it (it's gitignored), it never enters the checkpoint,
 *  and `git worktree remove` destroys it. What we seeded is a fact about this
 *  workspace, so it is stored as one. */
export function addProvisionPaths(workspaceId: string, rels: string[]): void {
  if (rels.length === 0) return;
  try {
    const merged = [...new Set([...readProvisionPaths(workspaceId), ...rels])];
    setWorkspaceMeta(
      workspaceId,
      PROVISION_PATHS_META_KEY,
      JSON.stringify(merged),
    );
  } catch (err) {
    // Optional metadata: failing to record it must never fail a create. The
    // pattern-based archive scan still covers the normal case.
    console.warn(
      `[worktree] could not record provisioned paths for ${workspaceId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function readProvisionPaths(workspaceId: string): string[] {
  const raw = getWorkspaceMeta(workspaceId, PROVISION_PATHS_META_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    // Malformed optional metadata must never block archive. Configured
    // files-to-copy are still resolved below and cover the normal UI path.
    return [];
  }
}

/** The workspace's own files that Files to copy covers: what its patterns match
 * in its folder today. */
export async function workspaceFilesToCopy(
  ws: Pick<Workspace, "path" | "repoRoot">,
): Promise<string[]> {
  // Enumerate this checkout, not the main checkout. A user may create a
  // configured ignored file (for example `.env.workspace`) only in this
  // worktree after creation; scanning main would omit it and silently lose it
  // on archive.
  //
  // Both PATTERN SETS apply, unioned. `.worktreeinclude` is a committed,
  // per-branch file, so a workspace branched before a pattern was added
  // (or one whose branch narrows the list) carries a different list from the
  // main checkout that SEEDED it. Scanning with the worktree's patterns
  // alone left every file seeded under a main-only pattern out of the
  // checkpoint — and `git worktree remove` then destroyed it with no way
  // back.
  //
  // The second scan is skipped when both checkouts resolve to the same
  // pattern list, which is the overwhelmingly common case (nobody edits
  // `.worktreeinclude` on a feature branch); the comparison is two file
  // reads against one more tree walk.
  const patternsDiffer =
    path.resolve(ws.repoRoot) !== path.resolve(ws.path) &&
    JSON.stringify(
      resolvePatternSource(ws.path, ws.repoRoot).patterns.map((p) => p.raw),
    ) !==
      JSON.stringify(
        resolvePatternSource(ws.repoRoot).patterns.map((p) => p.raw),
      );
  const scans = await Promise.all([
    resolveFilesToCopy(ws.path, {
      timeoutMs: 0,
      mainRepoRoot: ws.repoRoot,
      noSecondChance: true,
    }),
    ...(patternsDiffer
      ? [
          resolveFilesToCopy(ws.path, {
            timeoutMs: 0,
            mainRepoRoot: ws.repoRoot,
            patternRoot: ws.repoRoot,
            noSecondChance: true,
          }),
        ]
      : []),
  ]);
  for (const warning of scans.flatMap((s) => s.warnings)) {
    console.warn(`[worktree] ${warning}`);
  }
  if (scans.some((s) => !s.complete)) {
    throw new GitError({
      code: "STASH_FAILED",
      message: `Couldn't enumerate configured files-to-copy for ${ws.path}`,
      remediation:
        "The workspace is unchanged and still live. Repair the repository's Git metadata, then retry.",
    });
  }
  return [...new Set(scans.flatMap((s) => [...s.paths, ...s.deferredPaths]))];
}

type WorkspaceLifecycleFlight = {
  operation: WorkspaceLifecycleOperation;
  kind: string;
  promise: Promise<unknown>;
};
const workspaceLifecycleFlights = new Map<string, WorkspaceLifecycleFlight>();
const snapshotMaintenance = new Map<string, Promise<void>>();
// Creates need admission before their first Git read, when no row exists yet.
const creatingWorkspaces = new Map<Promise<CreatedWorkspace>, string>();
const repairingRepositories = new Set<string>();

/** Engine-side single flight is the authority across every renderer/device.
 * Same-operation repeats share one result. Conflicts fail before racing Git,
 * except a user-requested remove may queue behind this exact workspace's
 * prepared create (the provisional UI makes that sequence intentional). */
function withWorkspaceLifecycleFlight<T>(
  workspaceId: string,
  operation: WorkspaceLifecycleFlight["operation"],
  run: () => Promise<T>,
  kind: string = operation,
): Promise<T> {
  const maintenance = snapshotMaintenance.get(workspaceId);
  if (maintenance)
    return maintenance.then(() =>
      withWorkspaceLifecycleFlight(workspaceId, operation, run, kind),
    );
  const active = workspaceLifecycleFlights.get(workspaceId);
  if (active) {
    if (active.kind === kind) return active.promise as Promise<T>;
    // A prepared workspace is visible and actionable before its checkout
    // finishes. Archive/delete requested during that narrow window should mean
    // "finish constructing this exact owner, then remove it"—not a transient
    // validation error. Queue only behind CREATE and only for removal; every
    // other conflicting lifecycle pair remains fail-fast. Concurrent duplicate
    // removals converge on the single flight registered after create settles.
    if (
      active.operation === "create" &&
      (operation === "archive" || operation === "delete")
    ) {
      return active.promise.then(() =>
        withWorkspaceLifecycleFlight(workspaceId, operation, run, kind),
      ) as Promise<T>;
    }
    return Promise.reject(
      new GitError({
        code: "VALIDATION_FAILED",
        message: `Workspace ${workspaceId} is already being ${active.operation}d`,
        remediation: "Wait for the current workspace operation to finish.",
      }),
    );
  }
  // Its Git must not work in a folder that is about to go.
  const refresh = operation === "create" ? undefined : stopIndexRefresh(workspaceId);
  const promise = (refresh ? refresh.then(run) : run()).finally(() => {
    if (workspaceLifecycleFlights.get(workspaceId)?.promise === promise) {
      workspaceLifecycleFlights.delete(workspaceId);
    }
  });
  workspaceLifecycleFlights.set(workspaceId, { operation, kind, promise });
  return promise;
}

/** Exact local observation for a renderer whose lifecycle RPC timed out.
 *
 * `active` covers work that has started but has not reached the durable journal
 * yet (notably a create still resolving/fetching its base). `operation` and
 * `phase` retain an interrupted journal after the promise stops, which lets the
 * renderer distinguish "still running", "needs recovery", and "rolled back"
 * without guessing from a wall-clock timeout. */
export interface WorkspaceLifecycleStatus {
  active: boolean;
  operation: WorkspaceLifecycleOperation | null;
  phase: WorkspaceLifecyclePhase | null;
  startedAt: number | null;
}

export function getWorkspaceLifecycleStatus(
  workspaceId: string,
): WorkspaceLifecycleStatus {
  const active = workspaceLifecycleFlights.get(workspaceId);
  const journal = getWorkspaceLifecycle(workspaceId);
  return {
    active: active != null,
    operation: active?.operation ?? journal?.operation ?? null,
    phase: journal?.phase ?? null,
    startedAt: journal?.startedAt ?? null,
  };
}

/** Run `git` with the given args at the given cwd. Captures stderr for
 *  diagnostic context if the command fails. We always pass args as an
 *  array (never a single concatenated string) so user-supplied values
 *  can never inject. */
async function runGit(
  cwd: string,
  args: string[],
  opts: RunGitOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  // The shared runner provides the empty-cwd guard, bounded output, structured
  // errors, and bounded retries for transient Git lock contention. Lifecycle
  // operations on different workspaces can legitimately overlap in one repo;
  // their `git worktree` registry mutations go through
  // runWorktreeRegistryMutation instead, which admits one per repository.
  return runGitCommand(cwd, args, opts);
}

/** Read the current HEAD branch name in a repo. Throws GitError if the
 *  repo is in a detached state — we never want to base a new workspace
 *  off a detached HEAD silently.
 *
 *  Uses `rev-parse --abbrev-ref HEAD` (not `symbolic-ref`): symbolic-ref
 *  EXITS NON-ZERO on a detached HEAD, which made `runGit` throw a generic
 *  GIT_COMMAND_FAILED and left the clear "HEAD is detached" message below
 *  as dead code. `rev-parse --abbrev-ref` returns the literal "HEAD"
 *  on detach and exits 0, so we can detect it and raise the right error. */
async function currentBranchName(repoRoot: string): Promise<string> {
  const { stdout } = await runGit(repoRoot, [
    "rev-parse",
    "--abbrev-ref",
    "HEAD",
  ]);
  const name = stdout.trim();
  if (!name || name === "HEAD") {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message:
        "Repository HEAD is detached. Check out a branch in the root before creating a workspace.",
    });
  }
  return name;
}

interface WorktreeBase {
  download?: BaseDownload & { address: string };
  baseRef: string | null;
  baseBranch: string;
  /** The source branch the new branch publishes to. */
  push?: { remote: string; branch: string; fork?: string; pullRef?: string };
  pullRequest?: { number: number; url: string | null };
}

async function resolvePullRequestBase(
  repoRoot: string,
  { number, remote, headSha, targetBranch, headBranch, url, headRepository }: NonNullable<CreateWorkspaceInput["basePullRequest"]>,
): Promise<WorktreeBase> {
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "Invalid pull request number",
    });
  }
  const ref = `refs/pull/${number}/head`;
  const fetchedRef = `refs/zeros/create-pr/${randomUUID()}`;
  try {
    if (
      !/^[a-f0-9]{40}$/i.test(headSha) ||
      !(await repoHasRemote(repoRoot, remote))
    ) {
      throw new Error("Unverified pull request source");
    }
    const target = assertSafeGitRef(targetBranch, "pull request target branch");
    const targetRef = `refs/heads/${target}`;
    const trackingRef = `refs/remotes/${remote}/${target}`;
    await runGit(repoRoot, ["check-ref-format", targetRef]);
    const fetchRef = (refspec: string) => runGit(
      repoRoot,
      [
        "fetch", "--no-tags", "--no-prune", "--no-write-fetch-head",
        "--no-recurse-submodules", "--refmap=", "--", remote, refspec,
      ],
      { timeoutMs: 15_000 },
    );
    // An isolated ref keeps simultaneous creates and ordinary fetches from
    // replacing the selected commit while this request verifies it.
    await fetchRef(`${ref}:${fetchedRef}`);
    const { stdout } = await runGit(repoRoot, [
      "rev-parse", "--verify", `${fetchedRef}^{commit}`,
    ]);
    const commit = stdout.trim();
    if (commit !== headSha.toLowerCase()) throw new Error("Pull request head changed");
    // A comparison ref helps single-branch clones, but stale tracking refs
    // can prevent writing it. The verified checkout remains valid either way.
    if (!(await refExists(repoRoot, targetRef)) && !(await refExists(repoRoot, trackingRef))) {
      await fetchRef(`${targetRef}:${trackingRef}`).catch(() => {});
    }
    if (headBranch === undefined) return { baseRef: commit, baseBranch: targetBranch };
    const head = assertSafeGitRef(headBranch, "pull request head branch");
    await runGit(repoRoot, ["check-ref-format", `refs/heads/${head}`]);
    if (!headRepository) {
      // Track the PR's branch so status counts commits against it at once.
      await fetchRef(`+refs/heads/${head}:refs/remotes/${remote}/${head}`).catch(() => {});
    }
    return {
      baseRef: commit,
      baseBranch: targetBranch,
      push: { remote, branch: head, ...(headRepository ? { fork: headRepository, pullRef: ref } : {}) },
      pullRequest: { number, url: url ?? null },
    };
  } catch {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `Couldn't open pull request #${number}`,
      remediation: "Refresh sources and try again. Check that the pull request is open and the repository is reachable.",
    });
  } finally {
    await runGit(repoRoot, ["update-ref", "--no-deref", "-d", fetchedRef]).catch(() => {});
  }
}

/** Only an implicit Local base follows the remote. Keep the plain branch
 * name for comparisons and the exact ref for checkout. */
async function resolveWorktreeBase(
  input: CreateWorkspaceInput,
  internal?: InternalCreateWorkspaceOptions,
): Promise<WorktreeBase> {
  if (internal?.exactBaseCommit) {
    const commit = internal.exactBaseCommit.toLowerCase();
    if (
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) ||
      !(await localCommitAvailable(input.repoRoot, commit))
    ) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: "The commit to start from isn't in this repository",
      });
    }
    // A mutable branch could advance between export and materialization.
    return { baseRef: commit, baseBranch: internal.baseBranch ?? commit };
  }
  if (input.basePullRequest) {
    return resolvePullRequestBase(
      input.repoRoot,
      input.targetBranch ? { ...input.basePullRequest, targetBranch: input.targetBranch } : input.basePullRequest,
    );
  }
  const until = Date.now() + 4_000;
  const unborn = !(await refExists(input.repoRoot, "HEAD"));
  const remote = resolveRepoGit(input.repoRoot).remote;
  if (input.automation === "off") return resolveOfflineWorktreeBase(input, unborn, remote);
  if (unborn && !input.baseBranch) {
    const empty = await waitForBase(emptyPushDestination(input.repoRoot, remote, { direction: "fetch" }), Math.max(0, until - Date.now()));
    if (empty) return { baseRef: null, baseBranch: empty.branch };
  }
  // The picker uses full refs to distinguish local and remote branches. Store the plain branch name.
  if (input.baseBranch) {
    const selected = await selectedSourceBranch(input.repoRoot, input.baseBranch);
    if (!selected) return { baseRef: input.baseBranch, baseBranch: input.baseBranch };
    if (input.continueSource) {
      // Only the target itself starts a plain new branch. Any other source is
      // continued: start from it, push to it, target the chosen target branch
      // or else the default. A repository whose default can't be resolved
      // (e.g. a detached root with no remote) keeps the selected branch as its
      // target, as before.
      const target = input.targetBranch
        ? assertSafeGitRef(input.targetBranch, "target branch")
        : (await resolveDefaultWorktreeBase(input, unborn, remote, until).catch(() => null))?.baseBranch;
      if (target && selected.branch !== target) {
        return {
          baseRef: input.baseBranch,
          baseBranch: target,
          push: { remote: selected.remote ?? remote, branch: selected.branch },
        };
      }
    }
    return { baseRef: input.baseBranch, baseBranch: selected.branch };
  }
  return resolveDefaultWorktreeBase(input, unborn, remote, until);
}

/** The branch a host-mode workspace begins from when nobody named one. */
export async function offlineDefaultBranch(repoRoot: string, remote: string): Promise<string | null> {
  const { baseBranch, baseBranchExplicit } = resolveRepoGit(repoRoot);
  return (baseBranchExplicit ? baseBranch : null) ??
    (await repoHasRemote(repoRoot, remote) ? await detectRemoteDefaultBranch(repoRoot, remote, { offline: true }) : null) ?? baseBranch;
}

/** Host mode: the base comes from refs already in the repository. Nothing is
 * fetched or probed over the network, and the chosen commit must exist. */
async function resolveOfflineWorktreeBase(
  input: CreateWorkspaceInput,
  unborn: boolean,
  remote: string,
): Promise<WorktreeBase> {
  let base: WorktreeBase;
  if (input.continues) {
    const { remote, branch, target, pullRequest } = input.continues;
    base = { baseRef: `refs/remotes/${remote}/${branch}`, baseBranch: target, push: { remote, branch }, pullRequest };
  } else if (input.baseBranch) {
    const selected = await selectedSourceBranch(input.repoRoot, input.baseBranch);
    base = { baseRef: input.baseBranch, baseBranch: selected?.branch ?? input.baseBranch };
  } else {
    const hasRemote = await repoHasRemote(input.repoRoot, remote), def = await offlineDefaultBranch(input.repoRoot, remote);
    if (hasRemote && def && (await refExists(input.repoRoot, `refs/remotes/${remote}/${def}`))) {
      base = { baseRef: `${remote}/${def}`, baseBranch: def };
    } else if (def && (await refExists(input.repoRoot, `refs/heads/${def}`))) {
      base = { baseRef: def, baseBranch: def };
    } else {
      if (unborn) throw new GitError({ code: "VALIDATION_FAILED", message: NO_COMMITS_MESSAGE });
      const head = await currentBranchName(input.repoRoot);
      base = { baseRef: head, baseBranch: head };
    }
  }
  if (base.baseRef !== null) assertSafeGitRef(base.baseRef, "baseRef");
  if (base.baseRef === null || !(await localCommitAvailable(input.repoRoot, base.baseRef))) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "The workspace base isn't available in this repository on the host.",
    });
  }
  return base;
}

/** The start point already resolves to a commit in this repository. Shared by
 * every path that must not fetch: exact copy bases and host-mode creates. */
async function localCommitAvailable(repoRoot: string, ref: string): Promise<boolean> {
  return refExists(repoRoot, `${ref}^{commit}`);
}

/** A picker ref's plain branch name, and its remote for a remote-tracking ref. */
async function selectedSourceBranch(
  repoRoot: string,
  ref: string,
): Promise<{ branch: string; remote: string | null } | null> {
  if (ref.startsWith("refs/heads/")) {
    return { branch: ref.slice("refs/heads/".length), remote: null };
  }
  if (ref.startsWith("refs/remotes/")) {
    const { stdout } = await runGit(repoRoot, ["remote"]);
    const remote = stdout.trim().split("\n").filter(Boolean)
      .sort((a, b) => b.length - a.length)
      .find((name) => ref.startsWith(`refs/remotes/${name}/`));
    if (remote) return { branch: ref.slice(`refs/remotes/${remote}/`.length), remote };
  }
  return null;
}

async function resolveDefaultWorktreeBase(
  input: CreateWorkspaceInput,
  unborn: boolean,
  remote: string,
  until: number,
): Promise<WorktreeBase> {
  // Host mode never fetches; resolveOfflineWorktreeBase is its only base path.
  if (input.automation === "off") {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "createWorkspace: a host-mode base is resolved from local refs only",
    });
  }
  const {
    baseBranch: settingBase,
    baseBranchExplicit,
  } = resolveRepoGit(input.repoRoot);

  const address = await waitForBase(remoteAddress(input.repoRoot, remote), Math.max(0, until - Date.now()));
  if (address) {
    const download = input.baseBranch ? undefined
      : { ...await downloadDefaultBase(input.repoRoot, remote, settingBase, baseBranchExplicit, until), address };
    const def = download?.branch ?? (baseBranchExplicit ? settingBase
      : await waitForBase(detectRemoteDefaultBranch(input.repoRoot, remote), Math.max(0, until - Date.now())) ?? settingBase);
    for (const baseRef of [`refs/remotes/${remote}/${def}`, `refs/heads/${def}`]) {
      if (def && await refExists(input.repoRoot, baseRef)) return { baseRef, baseBranch: def, download };
    }
  }

  // No remote (or no usable remote ref): the local default branch, else HEAD.
  if (await refExists(input.repoRoot, `refs/heads/${settingBase}`)) {
    return { baseRef: settingBase, baseBranch: settingBase };
  }
  if (unborn) throw new GitError({ code: "VALIDATION_FAILED", message: NO_COMMITS_MESSAGE });
  const head = await currentBranchName(input.repoRoot);
  return { baseRef: head, baseBranch: head };
}

async function addUnbornWorktree(repoRoot: string, branch: string, folder: string): Promise<void> {
  assertSafeGitRef(branch, "unborn workspace branch");
  try {
    await runWorktreeRegistryMutation(repoRoot, ["worktree", "add", "--orphan", "-b", branch, folder]);
  } catch (error) {
    if (!isGitError(error) || !/unknown option .*orphan/i.test(String(error.context?.stderr))) throw error;
    // Older Git needs a commit to register a detached worktree. This seed
    // has no ref, and the checkout still begins with an unborn branch.
    const { stdout: tree } = await runGit(repoRoot, ["hash-object", "-t", "tree", "-w", "--stdin"], { input: "" });
    const { stdout: seed } = await runGit(repoRoot, ["commit-tree", tree.trim(), "-m", "Unborn worktree registration"], {
      env: {
        GIT_AUTHOR_NAME: "Zeros", GIT_AUTHOR_EMAIL: "worktree@zeros.build",
        GIT_COMMITTER_NAME: "Zeros", GIT_COMMITTER_EMAIL: "worktree@zeros.build",
      },
    });
    await runWorktreeRegistryMutation(repoRoot, ["worktree", "add", "--detach", "--no-checkout", folder, seed.trim()]);
    await runGit(folder, ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
  }
}

// (writeSeed removed — the crash-recovery seed now lives in app-data, written
// via state.ts `writeWorktreeSeed`, so no `.zeros/` is created in the worktree.)

// ── Late seed pass (guaranteed background seeding) ─────────────────────────
//
// The create-time seed scan runs under a small sync budget so a pathological
// cold-disk walk can't stall the create RPC. When that budget is exceeded —
// or the match set overflows the sync copy cap — the seeding is NOT skipped:
// this pass finishes it in the background, guaranteed. User-configured
// seeding (.worktreeinclude / file_include_globs / the .env* default) is
// never compromised, only (rarely) a few seconds late. The engine gates the
// background setup script AND run-on-create actions on `whenSeedingSettled`,
// so anything that might read a seeded file (.env, .npmrc, …) still sees the
// complete set.

const lateSeedPasses = new Map<string, Promise<void>>();

/** Ceiling for the background rescan. Not unbounded: `whenSeedingSettled`
 *  gates the setup command and run-on-create actions, so a scan that never
 *  returns is a workspace that never starts, with nothing in the log. */
const LATE_SEED_SCAN_TIMEOUT_MS = 5 * 60 * 1000;

/** Resolves when any pending late seed pass for the workspace has finished
 *  (immediately when none is pending — the normal case). Never rejects. */
export function whenSeedingSettled(workspaceId: string): Promise<void> {
  return lateSeedPasses.get(workspaceId) ?? Promise.resolve();
}

/** Seed gitignored config files (files-to-copy) into a worktree that was NOT
 *  created by createWorkspace — the from-branch / open-PR flow, which used to
 *  skip seeding entirely (a PR workspace started with no .env at all). Same
 *  contract as the create path: sync-bounded scan, best-effort per-file copy,
 *  guaranteed background completion when the scan is cut short or overflows.
 *  Never throws; never clobbers a file the branch checkout already contains
 *  (a committed file at a seed path wins over the main checkout's copy). */
export async function seedWorktreeFiles(args: {
  workspaceId: string;
  repoRoot: string;
  worktreePath: string;
}): Promise<void> {
  let ftc: Awaited<ReturnType<typeof resolveFilesToCopy>>;
  try {
    ftc = await resolveFilesToCopy(args.repoRoot);
  } catch (err) {
    // resolveFilesToCopy shouldn't throw, but seeding must never fail the flow.
    console.warn(
      `[worktree] files-to-copy resolve failed for ${args.workspaceId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }
  for (const w of ftc.warnings) console.warn(`[worktree] ${w}`);
  const seeded: string[] = [];
  for (const rel of ftc.paths) {
    // pathExists, not existsSync: existsSync follows symlinks, so a DANGLING
    // one committed on the base branch reads as "nothing here" and the copy
    // then writes through it, outside the worktree.
    if (pathExists(path.join(args.worktreePath, rel))) continue;
    try {
      await copyFromRepo(args.repoRoot, args.worktreePath, rel, {
        rejectNestedGitCheckout: true,
      });
      seeded.push(rel);
    } catch (err) {
      console.warn(
        `[worktree] files-to-copy: skipped "${rel}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  addProvisionPaths(args.workspaceId, seeded);
  if (seeded.length > 0) {
    console.log(
      `[worktree] seeded ${seeded.length} gitignored file(s) into ${args.workspaceId}`,
    );
  }
  if (!ftc.complete || ftc.deferredPaths.length > 0) {
    scheduleLateSeedPass({
      workspaceId: args.workspaceId,
      repoRoot: args.repoRoot,
      worktreePath: args.worktreePath,
      rescan: !ftc.complete,
      deferred: ftc.deferredPaths,
      explicit: new Set(),
    });
  }
}

interface LateSeedPassArgs {
  workspaceId: string;
  repoRoot: string;
  worktreePath: string;
  /** true → the create-time scan was cut short: re-enumerate unbounded.
   *  false → the scan was complete; only `deferred` still needs copying. */
  rescan: boolean;
  /** Known-but-deferred matches (sync copy cap overflow). */
  deferred: string[];
  /** Caller-explicit copyPaths — already provisioned synchronously (fatal on
   *  failure), so the late pass must not re-touch them. */
  explicit: Set<string>;
}

/** Start the guaranteed background completion of a cut-short/overflowed seed
 *  resolve. Exported for direct unit testing; production callers reach it only
 *  through createWorkspace. Per-file best-effort with three safety rules:
 *  bail if the worktree vanished (workspace deleted meanwhile), never clobber
 *  a path that already exists in the worktree (the sync pass seeded it, or the
 *  user/agent created it since), and log the outcome so a late pass is always
 *  visible in the log store. */
export function scheduleLateSeedPass(args: LateSeedPassArgs): void {
  const task = (async () => {
    try {
      let rels: string[];
      if (args.rescan) {
        // Not `timeoutMs: 0`. A truly unbounded `git ls-files` on a wedged
        // network mount never returns, and `whenSeedingSettled` gates the
        // setup command and every run-on-create action — so the workspace
        // would sit silently doing nothing, forever. A ceiling turns that into
        // a logged failure. Generous enough that no real scan reaches it.
        const ftc = await resolveFilesToCopy(args.repoRoot, {
          timeoutMs: LATE_SEED_SCAN_TIMEOUT_MS,
          noSecondChance: true,
        });
        for (const w of ftc.warnings)
          console.warn(`[worktree] late seed pass: ${w}`);
        // A rescan that ALSO came back short would otherwise log
        // "copied 0 file(s)" — indistinguishable from a healthy no-op, for the
        // one case where seeding genuinely did not happen.
        if (!ftc.complete) {
          console.error(
            `[worktree] late seed pass for ${args.workspaceId}: rescan did not complete — configured files may be missing from the workspace. Check the warnings above.`,
          );
        }
        rels = [...ftc.paths, ...ftc.deferredPaths];
      } else {
        rels = args.deferred;
      }
      rels = rels.filter((p) => !args.explicit.has(p));
      const seeded: string[] = [];
      let skipped = 0;
      for (const rel of rels) {
        // Workspace deleted while we worked — nothing left to seed.
        if (!existsSync(args.worktreePath)) return;
        if (pathExists(path.join(args.worktreePath, rel))) {
          skipped++;
          continue;
        }
        try {
          await copyFromRepo(args.repoRoot, args.worktreePath, rel, {
            rejectNestedGitCheckout: true,
          });
          seeded.push(rel);
        } catch (err) {
          console.warn(
            `[worktree] late seed pass: skipped "${rel}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      addProvisionPaths(args.workspaceId, seeded);
      console.log(
        `[worktree] late seed pass for ${args.workspaceId}: copied ${seeded.length} file(s)` +
          (skipped ? ` (${skipped} already present)` : ""),
      );
    } catch (err) {
      console.warn(
        `[worktree] late seed pass FAILED for ${args.workspaceId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  })().finally(() => {
    if (lateSeedPasses.get(args.workspaceId) === task) {
      lateSeedPasses.delete(args.workspaceId);
    }
  });
  lateSeedPasses.set(args.workspaceId, task);
}

export interface CreateWorkspaceInput extends CreateWorkspaceOptions {
  /** Absolute path to the repo root (the "main" working tree). Required
   *  — the engine doesn't guess the repo location for the caller. */
  repoRoot: string;
  /** A pull request to start from. `headBranch` opts into continuing it: the
   *  new branch pushes to that head branch, targets `targetBranch` (the PR's
   *  base) and is linked to the PR. Without it the workspace stacks on the PR
   *  head and targets `targetBranch`, as older renderers request. */
  basePullRequest?: {
    number: number;
    remote: string;
    headSha: string;
    targetBranch: string;
    headBranch?: string;
    url?: string;
    /** `owner/repo` of a fork's head; pushes there are refused, not redirected. */
    headRepository?: string;
  };
  /** With a `baseBranch` other than the repository default, start a fresh
   *  branch from it that pushes back to that branch and targets the default. */
  continueSource?: boolean;
  /** Create's chosen target: replaces the default (with `continueSource`) or
   *  the pull request's base (with `basePullRequest`) as the workspace target. */
  targetBranch?: string;
  /** Run the repo's resolved `scripts.setup` after the worktree is created.
   *  Defaults to true (local desktop). The REMOTE create path sets this false:
   *  a relay client must not be able to trigger host shell execution from the
   *  repository's committed or working-tree TOML, like the setupScript drop. */
  runRepoScripts?: boolean;
  /** A workspace id previously reserved by prepareWorkspaceCreate. The id is
   *  the ONLY identity the caller passes back — the path is always re-derived
   *  from trusted repo/branch metadata here, so a tampered path can't escape.
   *  Prepare is metadata-only; `git worktree add` creates the directory.
   *  With `automation: "off"` the host reserves this id on its own, without a
   *  prepared branch, so an interrupted create can be matched to its journal. */
  preparedId?: string;
  /** The branch name reserved alongside `preparedId` — the renderer shows it
   *  as the workspace's display name from the first frame, so the create must
   *  reuse it verbatim (shape-validated against the generator's format). */
  preparedBranch?: string;
  /** Renderer-created optimistic chat bound to the prepared path. If create is
   * rolled back, recovery removes this exact empty-shell identity so a crash
   * cannot resurrect a chat pointing at a folder that never became usable. */
  optimisticChatId?: string;
}

export type InternalWorkspaceProvisionContext = {
  workspaceId: string;
  canonicalId: string | null;
  repoRoot: string;
  workspacePath: string;
  baseCommit: string | null;
};

/** Engine-internal extension used by crash-safe copies: cloud→local, and a fork
 * of a Local workspace. It is a second function argument, so WorkspaceService's
 * JSON operation cannot forward a callback or select a canonical identity/base
 * commit. */
export type InternalCreateWorkspaceOptions = {
  canonicalId?: string;
  exactBaseCommit?: string;
  /** What Changes and pull requests compare with. Absent: the exact commit. */
  baseBranch?: string;
  /** The commit the copied branch itself began at. The new branch's reflog begins there too: forkPoint()
   * reads that once the base has absorbed the work. */
  branchOrigin?: string;
  /** `provision` lays out Files to copy itself, so the main checkout's are not used. */
  ownFilesToCopy?: boolean;
  /** Runs first inside the journaled create, before any branch or folder exists. */
  capture?: (context: InternalWorkspaceProvisionContext) => Promise<void>;
  provision?: (context: InternalWorkspaceProvisionContext) => Promise<void>;
  beforePublish?: (context: InternalWorkspaceProvisionContext) => void;
};

/** The shape a prepared/generated workspace id must match — the exact output
 *  of generateWorkspaceId. Anything else is rejected before it can reach a
 *  path join. */
const WORKSPACE_ID_RE = /^ws_[a-z0-9]{6}-[a-z0-9-]+$/;
/** The allocators' exact NAME output — a workspace number ("w-310") with its
 *  taken-name variant ("w-310-2"), or a legacy colour ("Cream") with the
 *  exhaustion fallback suffix ("Cream-v2"). Anchored at the END of the branch
 *  so the prefix can be peeled off whatever it is. Was
 *  `/^zeros\/[a-z]+-[0-9a-f]{4}$/` before the 2026-07-29 colour scheme, and
 *  `/^zeros\/…/` before Settings → Git made the prefix a choice. Colours stay
 *  accepted for a create journaled by an older build. */
const PREPARED_NAME_RE =
  /(?:w-[1-9][0-9]{0,9}(?:-[1-9][0-9]?)?|[A-Z][a-z]{2,15}(?:-v[1-9][0-9]{0,2})?)$/;

/** Is this a branch prepareWorkspaceCreate could have produced?
 *
 *  `preparedBranch` arrives from the renderer, so it is untrusted input that
 *  ends up as a `git update-ref` argument — this is the shape gate in front of
 *  it (assertSafeGitRef is the second). Structural rather than one regex,
 *  because the prefix is now open-ended: peel the allocator's fixed name off
 *  the tail, then hold the namespace that remains to the SAME validator that
 *  accepted it as a setting.
 *
 *  Byte-identity against normalizeBranchPrefix, not merely "normalizes to
 *  something legal": that is what rejects ` jordan/Cream` and `jordan//Cream`,
 *  whose namespaces would otherwise be repaired into a legal one and let a
 *  string the allocator could never have produced through the gate.
 *
 *  Rejects e.g. `--upload-pack=x/Cream` (namespace fails the grammar) and
 *  `zeros/../../etc` (no allocator name at the tail). */
function isPreparedBranch(branch: string): boolean {
  const match = PREPARED_NAME_RE.exec(branch);
  if (!match) return false;
  // The name half must ALSO clear isValidBranchName, which folds case against
  // RESERVED_BRANCHES. PREPARED_NAME_RE on its own matches "Main" / "Master" /
  // "Release", and now that the prefix is optional a bare "Main" would be
  // accepted — creating `refs/heads/Main`, which is the same loose ref as
  // `main` on a case-insensitive filesystem. The old `/^zeros\/…/` pattern
  // excluded those only as a side effect of demanding the namespace.
  if (!isValidBranchName(match[0])) return false;
  const head = branch.slice(0, branch.length - match[0].length);
  if (head === "") return true; // branch_prefix_type = "none"
  // The allocator joins with exactly one "/" (joinBranchPrefix), so a prefixed
  // branch it produced ALWAYS has the separator here. Demanding it is what
  // keeps the gate at "could prepareWorkspaceCreate have emitted this": a head
  // that merely satisfies the prefix grammar without a separator describes
  // `mainCream` / `zeros.Cream` / `a.b-Cream`, none of which the allocator can
  // produce. (There is no legacy shape to admit — the separator-less
  // `myname-Cream` needed a configurable prefix, which has never shipped.)
  if (!head.endsWith("/")) return false;
  const namespace = head.slice(0, -1);
  return normalizeBranchPrefix(namespace) === namespace;
}

/** Validate the complete opaque reservation returned by
 * prepareWorkspaceCreate before a crash-resumed coordinator trusts it. The
 * branch and slug are later used in Git ref/path operations, so persisted
 * state receives the same shape gate as a live renderer request. */
export function isPreparedWorkspaceCreateIdentity(input: {
  workspaceId: string;
  branch: string;
  repoSlug: string;
}): boolean {
  return (
    WORKSPACE_ID_RE.test(input.workspaceId) &&
    /^[a-z0-9][a-z0-9-]*$/.test(input.repoSlug) &&
    !input.repoSlug.includes("..") &&
    isPreparedBranch(input.branch)
  );
}

/** Filesystem-safe, human-readable directory component. Git branch names may
 * contain slashes and repository folders may contain spaces; neither should
 * create accidental nested owners under the managed workspaces root. */
function workspaceDirectorySegment(value: string, fallback: string): string {
  const segment = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 96);
  return segment && segment !== "." && segment !== ".." ? segment : fallback;
}

/** The visible, user-navigable layout:
 *   <workspaces root>/<repository folder>/<human workspace name>
 *
 * Repository basenames are preferred (`.../Documents/widgets` → `widgets`).
 * If two registered repositories share that basename, the globally unique
 * repoSlug is used for the colliding owner. Existing workspace paths are never
 * moved; this governs new creates only. */
function managedRepositoryDirectory(
  repoRoot: string,
  repoSlug: string,
): string {
  const preferred = workspaceDirectorySegment(
    path.basename(repoRoot),
    repoSlug,
  );
  const normalizedRoot = canonicalRepoRoot(repoRoot);
  // One root for every workspace regardless of mode. Design is a reversible
  // MODE of a workspace (see git/design-mode.ts), not a species with its own
  // placement; designWorktreesRoot() survives only for rows created by
  // pre-mode builds (state seeding still scans it).
  const managedRoot = path.resolve(worktreesRoot());
  // Once an owner has any managed workspace, its repository directory is
  // durable identity. A second same-basename repository registered later must
  // not make future workspaces jump from `<basename>/…` to `<repoSlug>/…`.
  for (const workspace of listWorkspacesFromDb({ repoSlug })) {
    if (canonicalRepoRoot(workspace.repoRoot) !== normalizedRoot) continue;
    // An adopted checkout is external placement, not a naming decision for
    // future Zeros-owned folders.
    if (isAdoptedWorkspace(workspace.id)) continue;
    const relative = path.relative(managedRoot, path.resolve(workspace.path));
    const parts = relative.split(path.sep);
    if (
      parts.length >= 2 &&
      parts[0] &&
      // Pre-human-layout builds stored
      // `<root>/<repoSlug>/<workspaceId>`. Do not perpetuate that legacy slug
      // merely because one such row survives; the next create should use the
      // repository basename users recognize.
      !WORKSPACE_ID_RE.test(parts[1] ?? "") &&
      parts[0] !== ".." &&
      !path.isAbsolute(relative)
    ) {
      return parts[0];
    }
  }
  const preferredKey = preferred.toLocaleLowerCase();
  const ownerRoots = new Set([
    ...listKnownRepoRoots(),
    ...listWorkspacesFromDb().map((workspace) => workspace.repoRoot),
  ]);
  const collides = [...ownerRoots].some(
    (knownRoot) =>
      canonicalRepoRoot(knownRoot).toLocaleLowerCase() !==
        normalizedRoot.toLocaleLowerCase() &&
      workspaceDirectorySegment(
        path.basename(knownRoot),
        repoSlug,
      ).toLocaleLowerCase() === preferredKey,
  );
  return collides
    ? workspaceDirectorySegment(repoSlug, "repository")
    : preferred;
}

/** Host creation (automation off) only runs inside a host profile, and its
 * checkout must physically sit in the profile's workspace root. */
export function hostContainment(workspacePath: string): void {
  if (!hostWorkspacesRoot())
    throw new GitError({ code: "VALIDATION_FAILED", message: "createWorkspace: automation off is for a host profile only" });
  try {
    assertHostWorkspacePath(workspacePath);
  } catch (error) {
    throw new GitError({ code: "VALIDATION_FAILED", message: `createWorkspace: ${(error as Error).message}` });
  }
}

function workspaceContainer(repoRoot: string, repoSlug: string): string {
  // A host profile ignores the person's workspaces.path preference: its
  // checkouts stay inside the profile.
  const hostRoot = hostWorkspacesRoot();
  if (hostRoot) return path.join(hostRoot, managedRepositoryDirectory(repoRoot, repoSlug));
  const settings = opSettingsResolve(repoRoot).effective.workspaces as { path?: unknown } | undefined;
  return validateWorkspacesPath(settings?.path, repoRoot) ??
    path.join(worktreesRoot(), managedRepositoryDirectory(repoRoot, repoSlug));
}

/** Deterministic target path shared by prepare/create/from-branch. The branch
 * is the name users already see in the UI; strip Zeros' internal namespace so
 * `zeros/lupine-1a2b` becomes the readable folder `lupine-1a2b`. */
export function managedWorkspacePath(
  repoRoot: string,
  repoSlug: string,
  branch: string,
): string {
  const displayBranch = branchDisplayName(branch);
  const root = workspaceContainer(repoRoot, repoSlug);
  const workspaceDirectory = workspaceDirectorySegment(
    displayBranch,
    "workspace",
  );
  const target = path.join(root, workspaceDirectory);
  const resolved = path.resolve(target);
  if (resolved === root || !resolved.startsWith(root + path.sep)) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `Workspace path escapes the managed root: ${target}`,
    });
  }
  return target;
}

/** Names handed out by prepareWorkspaceCreate that have no DB row yet.
 *
 *  prepare and create are SEPARATE engine operations: the renderer prepares
 *  (to show the name and navigate), then creates. prepare is metadata-only by
 *  design — it writes no row — so between the two, nothing in the DB, git, or
 *  the filesystem records that the name is spoken for. Two "New Workspace"
 *  clicks in quick succession therefore both allocated the same name under the
 *  old code, and the second create died on the pre-insert revalidation with
 *  "create again for a fresh name". The random hex tail hid this; colour names
 *  do not.
 *
 *  The engine is the single writer for zeros.db (see migrations.ts), so an
 *  in-process map is sufficient — there is no second process to coordinate
 *  with. Entries expire: an abandoned prepare (user closes the dialog, create
 *  never arrives) must not hold a name out of the pool forever. The TTL is far
 *  longer than any real prepare→create gap, so it only ever collects garbage.
 *
 *  Keyed by repository folder and lowercased display name. Neither a path
 *  nor a branch name can contain the NUL separator.
 *
 *  Written as the ESCAPE `\u0000`, not a literal NUL byte. It was a literal
 *  until 2026-07-29, which made this whole 3.5k-line file read as binary:
 *  `file` reported "data", `grep` silently matched nothing without `-a`, and
 *  git diffed it as a blob. Same character, same behaviour, greppable source. */
const preparedNameReservations = new Map<string, number>();
const PREPARED_NAME_TTL_MS = 10 * 60_000;

function reservationKey(repoRoot: string, name: string): string {
  return `${canonicalRepoRoot(repoRoot)}\u0000${name.toLowerCase()}`;
}

/** Atomically claim a prepared name after the allocator's async snapshot.
 * Concurrent prepares may all select the same candidate before any of them
 * reaches this synchronous compare-and-set; exactly one wins and the others
 * retry against the now-visible reservation. */
function tryReservePreparedName(repoRoot: string, branch: string): boolean {
  const key = reservationKey(repoRoot, branchDisplayName(branch));
  const now = Date.now();
  const currentExpiry = preparedNameReservations.get(key);
  if (currentExpiry != null && currentExpiry > now) return false;
  preparedNameReservations.set(key, now + PREPARED_NAME_TTL_MS);
  return true;
}

/** Called once a DB row owns the name — the row is now the reservation. */
function releasePreparedName(repoRoot: string, branch: string): void {
  preparedNameReservations.delete(
    reservationKey(repoRoot, branchDisplayName(branch)),
  );
}

function activePreparedNames(repoRoot: string): string[] {
  const now = Date.now();
  const prefix = `${canonicalRepoRoot(repoRoot)}\u0000`;
  const out: string[] = [];
  for (const [key, expiresAt] of preparedNameReservations) {
    if (expiresAt <= now) {
      preparedNameReservations.delete(key);
      continue;
    }
    if (key.startsWith(prefix)) out.push(key.slice(prefix.length));
  }
  return out;
}

/** Every workspace name already claimed in this repo, from all three
 *  authorities that can hold one. A name is unavailable if ANY of them has it:
 *
 *    - a DB row (archived included — an archived "Cream" keeps its name);
 *    - a git ref under `zeros/` (a row can be deleted while its branch lives);
 *    - a directory in the repo's workspace folder (renameBranch moves the ref
 *      and the row but NOT the folder, so a stale "Cream" folder can outlive
 *      both — populating it would silently adopt someone else's files).
 *
 *  Gathered in bulk — one query, one git call, one readdir — because the
 *  allocator tests all 350 names at once. Doing it per-candidate would mean up
 *  to 350 `git rev-parse` spawns per workspace create.
 *
 *  Returned lowercased: callers compare case-insensitively (macOS filesystems
 *  fold case, and git loose refs are files). */
async function collectUsedWorkspaceNames(
  repoRoot: string,
  repoSlug: string,
): Promise<{
  /** Display names already claimed, lowercased. */
  used: Set<string>;
  /** Every local branch this repo has, lowercased and whole (not just the
   *  display name). Only the prefix D/F check needs these — see
   *  branchPrefixIsBlocked — but they fall out of the same `for-each-ref`, so
   *  returning them costs nothing. Empty if the git call failed. */
  branches: Set<string>;
}> {
  const used = new Set<string>();
  const branches = new Set<string>();
  for (const branch of listWorkspaceBranches(repoRoot)) {
    used.add(branchDisplayName(branch).toLowerCase());
  }
  for (const name of activePreparedNames(repoRoot)) used.add(name);
  // Refs. A failure here (corrupt repo, git missing) must not block creation:
  // the DB and filesystem checks still apply, and `git worktree add -b` is the
  // final authority — it refuses to clobber an existing branch.
  try {
    // ALL local heads, not just `refs/heads/zeros/*`. Two reasons:
    //   • Settings → Git makes the prefix a choice, so this repo may hold
    //     workspace branches under several prefixes (`zeros/Cream` created
    //     last month, `jordan/Cream` today) — globbing one prefix would
    //     miss the others and hand out a name whose FOLDER already exists.
    //   • The checkout folder is named after the display name alone, so any
    //     branch ending in `/Cream` — ours or the user's — contends for the
    //     same directory. Treating the whole ref space as the authority costs
    //     at most a few skipped names out of 350.
    const { stdout } = await runGitCommand(repoRoot, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/heads/",
    ]);
    const refPrefix = "refs/heads/";
    for (const line of stdout.split("\n")) {
      const ref = line.trim();
      if (!ref.startsWith(refPrefix)) continue;
      const branch = ref.slice(refPrefix.length);
      branches.add(branch.toLowerCase());
      const name = branchDisplayName(branch);
      if (name) used.add(name.toLowerCase());
      // Reserve an allocator name found ANYWHERE in the ref path, not just at
      // the tail branchDisplayName looks at. Two conflicts need this, and both
      // end in git's opaque "cannot lock ref" at create time:
      //   • `refs/heads/jordan/Cream/wip` makes `refs/heads/jordan/Cream` a
      //     DIRECTORY, so handing out `Cream` again under prefix `jordan`
      //     cannot create the ref;
      //   • with no prefix configured the branch IS the bare name, so an
      //     unrelated `refs/heads/Bone/wip` blocks `Bone` the same way.
      // branchDisplayName can't see either — a `wip` tail isn't allocator-
      // shaped, so it returns the whole ref and reserves nothing useful.
      // Over-reserving is the safe direction: it costs one colour out of 350.
      for (const part of branch.split("/")) {
        const allocated = allocatedNameSuffix(part);
        if (allocated) used.add(allocated.toLowerCase());
      }
    }
  } catch {
    /* best effort; worktree add remains authoritative */
  }
  // Directory entries under this repo's workspace container.
  const container = workspaceContainer(repoRoot, repoSlug);
  // A host's container is checked before it is read: a linked folder on the
  // way down must never be enumerated, not only never written.
  if (hostWorkspacesRoot()) hostContainment(path.join(container, "x"));
  try {
    for (const entry of await readdir(container)) {
      used.add(entry.toLowerCase());
    }
  } catch {
    /* container doesn't exist yet — nothing claimed on disk */
  }
  return { used, branches };
}

/** The NAMESPACE a new workspace branch goes under, per Settings → Git — a
 *  bare segment with no separator, or null for "no prefix" (`none`). The
 *  separator is added once, by joinBranchPrefix, so every type produces
 *  `<namespace>/<Name>` and none of them can emit a doubled or missing slash.
 *
 *  Every failure path falls back to `zeros` rather than to null: that namespace
 *  is what marks a ref as workspace-owned, and silently creating unprefixed
 *  branches in a user's repo because a lookup failed would litter it with names
 *  indistinguishable from their own. A settings problem must never block or
 *  reshape workspace creation.
 *
 *  Unset means `github` (DEFAULT_BRANCH_PREFIX_TYPE), not `zeros` — so on a
 *  signed-in machine that has never touched Settings → Git, new branches read
 *  `jordan/Cream`. `zeros/` is then only the fallback for an unknown login. */
export async function resolveNewBranchPrefix(
  repoRoot: string,
  /** The connected GitHub login, for `branch_prefix_type = "github"`.
   *  Defaults to the process-cached login — deliberately NOT a live /user
   *  call: creating a workspace must not block on (or fail because of) the
   *  network. Overridable so tests can pin it. */
  githubLogin: string | null = cachedGithubLogin(),
): Promise<string | null> {
  let config;
  try {
    config = resolveRepoGit(repoRoot);
  } catch {
    // resolveRepoGit swallows its own failures, so this is belt-and-braces —
    // but it must still mean the DEFAULT type, not the historical `zeros`, or
    // an unreadable settings tree would quietly answer a different question
    // from an empty one.
    return branchPrefixFor(undefined, null, githubLogin);
  }
  return branchPrefixFor(config.branchPrefixType, config.branchPrefix, githubLogin);
}

/** Would `<namespace>/<anything>` collide with an existing ref?
 *
 *  Git stores loose refs as files, so `refs/heads/main` being a FILE makes it
 *  impossible to also create the DIRECTORY `refs/heads/main/`. Configure the
 *  prefix as `main` (or connect a GitHub account whose login already exists as
 *  a branch) and every single workspace create would die with git's
 *  "cannot lock ref … 'refs/heads/main' exists" — an opaque failure from a
 *  setting made once, somewhere else, weeks earlier.
 *
 *  Cheap to rule out because the caller already listed every head for the
 *  used-name scan. Any namespace component counts: with prefix `a/b`, an
 *  existing `refs/heads/a` blocks it just as `refs/heads/a/b` does. */
function branchPrefixIsBlocked(
  prefix: string,
  existingBranches: ReadonlySet<string>,
): boolean {
  const parts = prefix.split("/");
  for (let i = 1; i <= parts.length; i += 1) {
    if (existingBranches.has(parts.slice(0, i).join("/").toLowerCase()))
      return true;
  }
  return false;
}

/** Allocate a free workspace branch (`zeros/Cream`, or whatever prefix
 *  Settings → Git configures) for this repo.
 *
 *  Snapshot-based, so it cannot by itself prevent two concurrent creates from
 *  picking the same name — the UNIQUE index on (repo_slug, lower(branch))
 *  does that, and callers retry. Calling this in the retry loop is what makes
 *  the retry converge: each attempt re-reads the used-set, so the loser of a
 *  race sees the winner's name and picks a different one.
 *
 *  Note the used-set is keyed on the NAME, not the full branch: "Cream" stays
 *  taken in this repo even if the prefix setting changed since it was created,
 *  so flipping the setting can never hand out a second workspace whose folder
 *  (which is named after the display name alone) would collide on disk. */
export async function allocateWorkspaceBranch(
  repoRoot: string,
  repoSlug: string,
  /** The workspace's number: its branch is `w-<n>`. Null keeps the legacy
   *  colour name, for a row that predates numbering. */
  number: number | null,
  githubLogin: string | null = cachedGithubLogin(),
  ending?: string,
): Promise<string> {
  const { used, branches } = await collectUsedWorkspaceNames(
    repoRoot,
    repoSlug,
  );
  const name =
    number === null
      ? pickFreeColourName(used)
      : pickFreeWorkspaceNumberName(number, used, ending);
  if (!name) {
    throw new GitError({
      code: "WORKSPACE_ALREADY_EXISTS",
      message:
        number === null
          ? "Could not allocate a workspace name: every colour name is in use in this repository."
          : `Could not allocate a branch for w-${number}: every variant of its name is in use in this repository.`,
      remediation:
        "Delete or archive-and-remove some workspaces in this repository, then retry.",
    });
  }
  const configured = await resolveNewBranchPrefix(repoRoot, githubLogin);
  // null is the `none` SETTING, not a failure — resolveNewBranchPrefix already
  // substitutes the default for everything it can't resolve, so a null here is
  // the user's answer and there is nothing to fall back from. (Folding this
  // into the candidate walk below silently turned `none` back into `zeros/`.)
  if (configured === null) return joinBranchPrefix(null, name);

  // A namespace that already exists as a branch cannot hold one (git's loose
  // refs are files). Rather than fail every create until the user finds the
  // setting, degrade: to the default, and if THAT is blocked too, to no prefix
  // at all, which needs no directory. Same principle as the fallbacks inside
  // resolveNewBranchPrefix — a settings problem degrades the name, never the
  // creation — and noisy, because the pane goes on previewing the namespace it
  // was told to use and has no way to know about this repo's refs.
  if (!branchPrefixIsBlocked(configured, branches))
    return joinBranchPrefix(configured, name);
  const fallback = branchPrefixIsBlocked(DEFAULT_BRANCH_PREFIX, branches)
    ? null
    : DEFAULT_BRANCH_PREFIX;
  console.warn(
    `[worktree] branch prefix "${configured}" is already a branch in this repo — ` +
      "a ref cannot be both a file and a directory, so new workspace branches " +
      `will use ${fallback ? `"${fallback}/"` : "no prefix"} instead.`,
  );
  return joinBranchPrefix(fallback, name);
}

export interface PreparedWorkspaceCreate {
  workspaceId: string;
  path: string;
  repoSlug: string;
  branch: string;
  /** The Local workspace number reserved for this create (`w-<n>`). */
  number: number;
}

type WorkspaceBranchOwnershipOperation = "create" | "restore";

function workspaceBranchOwnershipRef(
  operation: WorkspaceBranchOwnershipOperation,
  workspaceId: string,
): string {
  return `refs/zeros/${operation}/${workspaceId}`;
}

/** Atomically create a user-visible branch and hidden ownership proof at the
 * same commit. Recovery can then distinguish a branch this lifecycle owns from
 * an identically-named ref another process won, even if the process stops
 * before the next SQLite phase write. */
async function createOwnedBranch(args: {
  repoRoot: string;
  workspaceId: string;
  branch: string;
  startPoint: string;
  operation: WorkspaceBranchOwnershipOperation;
}): Promise<string> {
  assertSafeGitRef(args.branch, "workspace branch");
  assertSafeGitRef(args.startPoint, "workspace branch start");
  await runGit(args.repoRoot, ["check-ref-format", "--branch", args.branch]);
  const { stdout } = await runGit(args.repoRoot, [
    "rev-parse",
    "--verify",
    `${args.startPoint}^{commit}`,
  ]);
  const commit = stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(commit)) {
    throw new GitError({
      code: "GIT_COMMAND_FAILED",
      message: `Couldn't resolve workspace branch start ${args.startPoint}`,
    });
  }
  const branchRef = `refs/heads/${args.branch}`;
  const ownershipRef = workspaceBranchOwnershipRef(
    args.operation,
    args.workspaceId,
  );
  // Keep the ordinary `git branch` creation record even though the branch and
  // ownership marker are created through one ref transaction. forkPoint()
  // relies on this durable record after the base absorbs the branch: at that
  // point base..HEAD is empty, but the oldest genuine creation reflog still
  // identifies the commit the workspace forked from.
  await runGit(
    args.repoRoot,
    [
      "update-ref",
      "--create-reflog",
      "-m",
      `branch: Created from ${args.startPoint}`,
      "--stdin",
    ],
    {
      input:
        `start\n` +
        `create ${branchRef} ${commit}\n` +
        `create ${ownershipRef} ${commit}\n` +
        `prepare\ncommit\n`,
    },
  );
  return commit;
}

export async function createOwnedWorkspaceBranch(args: {
  repoRoot: string;
  workspaceId: string;
  branch: string;
  startPoint: string;
}): Promise<string> {
  const commit = await createOwnedBranch({ ...args, operation: "create" });
  setWorkspaceMeta(args.workspaceId, "owned_branch", args.branch);
  return commit;
}

/** Move a branch this create owns, and its ownership proof with it, so rollback still recognizes the branch. */
async function advanceOwnedWorkspaceBranch(args: {
  repoRoot: string;
  workspaceId: string;
  branch: string;
  from: string;
  to: string;
}): Promise<void> {
  const refs = [`refs/heads/${args.branch}`, workspaceBranchOwnershipRef("create", args.workspaceId)];
  await runGit(args.repoRoot, ["update-ref", "-m", "branch: Forked from another workspace", "--stdin"], {
    input: ["start", ...refs.map((ref) => `update ${ref} ${args.to} ${args.from}`), "prepare", "commit", ""].join("\n"),
  });
}

function createOwnedRestoreBranch(args: {
  repoRoot: string;
  workspaceId: string;
  branch: string;
  startPoint: string;
}): Promise<string> {
  return createOwnedBranch({ ...args, operation: "restore" });
}

/** Publication makes rollback ownership irrelevant. Marker cleanup is
 * best-effort and deliberately happens after the SQLite commit; a stale hidden
 * ref is harmless, while deleting it before a crash could weaken rollback. */
async function clearWorkspaceBranchOwnershipMarkerFor(
  repoRoot: string,
  workspaceId: string,
  operation: WorkspaceBranchOwnershipOperation,
): Promise<void> {
  await runGit(repoRoot, [
    "update-ref",
    "-d",
    workspaceBranchOwnershipRef(operation, workspaceId),
  ]).catch(() => {});
}

export function clearWorkspaceBranchOwnershipMarker(
  repoRoot: string,
  workspaceId: string,
): Promise<void> {
  return clearWorkspaceBranchOwnershipMarkerFor(
    repoRoot,
    workspaceId,
    "create",
  );
}

async function restoreBranchOwnershipState(
  repoRoot: string,
  workspaceId: string,
  branch: string,
): Promise<"absent" | "owned" | "branch-missing" | "mismatch"> {
  const marker = await revParseCommitOrNull(
    repoRoot,
    workspaceBranchOwnershipRef("restore", workspaceId),
  );
  if (!marker) return "absent";
  const branchCommit = await revParseCommitOrNull(
    repoRoot,
    `refs/heads/${branch}`,
  );
  if (!branchCommit) return "branch-missing";
  return branchCommit === marker ? "owned" : "mismatch";
}

/** Delete a create-owned branch only when its hidden marker still points at the
 * same commit. `absent` means no branch was atomically claimed by this create;
 * `mismatch` preserves a branch that has since gained unrelated/user work. */
async function deleteOwnedWorkspaceBranch(
  repoRoot: string,
  workspaceId: string,
  branch: string,
): Promise<"deleted" | "absent" | "mismatch"> {
  const ownershipRef = workspaceBranchOwnershipRef("create", workspaceId);
  const marker = await revParseCommitOrNull(repoRoot, ownershipRef);
  if (!marker) return "absent";
  const branchRef = `refs/heads/${branch}`;
  const branchCommit = await revParseCommitOrNull(repoRoot, branchRef);
  if (branchCommit && branchCommit !== marker) return "mismatch";
  const registrations = await listWorktreeRegistrations(repoRoot, {
    strict: true,
  });
  if ([...registrations.values()].some((value) => value === branch)) {
    return "mismatch";
  }
  const commands = [
    "start",
    ...(branchCommit ? [`delete ${branchRef} ${branchCommit}`] : []),
    `delete ${ownershipRef} ${marker}`,
    "prepare",
    "commit",
    "",
  ].join("\n");
  await runGit(repoRoot, ["update-ref", "--stdin"], { input: commands });
  await runGit(repoRoot, [
    "config",
    "--remove-section",
    `branch.${branch}`,
  ]).catch(() => {});
  return "deleted";
}

/** Reserve a workspace identity BEFORE the real create runs, so the renderer
 * can navigate to the final path the moment the user clicks. The directory is
 * intentionally NOT created here: if the client disconnects after prepare (or
 * its request times out), there is no empty orphan to leak forever. Folder-keyed
 * renderer surfaces are guarded by the settling state until create commits.
 * Initialized checkouts only need local validation before naming. */
export async function prepareWorkspaceCreate(input: {
  repoRoot: string;
  repoSlug?: string;
  prompt?: string;
  kind?: WorkspaceKind;
}): Promise<PreparedWorkspaceCreate> {
  if (!(await isRepo(input.repoRoot))) {
    throw new GitError({
      code: "NOT_A_REPO",
      message: `prepareWorkspaceCreate: ${input.repoRoot} is not a git repository`,
    });
  }
  // Unborn checkouts must prove a usable base before the renderer navigates.
  if (!(await refExists(input.repoRoot, "HEAD"))) await resolveWorktreeBase(input);
  const repoSlug = workspaceRepoSlug(input.repoRoot, input.repoSlug ||
    projectForRoot(input.repoRoot)?.repoSlug || repoSlugFromOriginUrl(await readOriginUrl(input.repoRoot)));
  if (!/^[a-z0-9][a-z0-9-]*$/.test(repoSlug) || repoSlug.includes("..")) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `prepareWorkspaceCreate: invalid repoSlug "${repoSlug}"`,
    });
  }
  const workspaceId = generateWorkspaceId(input.prompt);
  if (!WORKSPACE_ID_RE.test(workspaceId) || getWorkspaceById(workspaceId)) {
    // A 6-hex collision with an existing row is ~1-in-16M; just ask the
    // caller to retry rather than looping here.
    throw new GitError({
      code: "WORKSPACE_ALREADY_EXISTS",
      message: `prepareWorkspaceCreate: id collision for ${workspaceId}. Retry.`,
    });
  }
  // The renderer shows `w-<n>` from the first frame, so the number is held
  // durably now and the create's row consumes it. Local workspaces belong to
  // Local (organizations create in the cloud), so the owner is Local's.
  const number = reserveWorkspaceNumber(workspaceId, null);
  // Reserve the branch name too — it names the workspace's folder. Avoid a
  // stale filesystem occupant as well as a DB collision; a leaked folder from
  // an older build must never be silently overwritten. (The initial mode no
  // longer affects placement — one root for every workspace — so prepare
  // doesn't read input.kind anymore; create still does.)
  let branch = "";
  let workspacePath = "";
  for (let attempt = 0; attempt < 20; attempt++) {
    // Re-reads the used-set each attempt, so a name that lost a race to a
    // concurrent create is seen as taken on the next pass.
    const candidate = await allocateWorkspaceBranch(
      input.repoRoot,
      repoSlug,
      number,
    );
    const candidatePath = managedWorkspacePath(
      input.repoRoot,
      repoSlug,
      candidate,
    );
    if (
      !getWorkspaceByBranch(input.repoRoot, candidate) &&
      !(await refExists(input.repoRoot, `refs/heads/${candidate}`)) &&
      !existsSync(candidatePath)
    ) {
      // Everything above can overlap with another prepare. Claim only after
      // the final await, with no yield between this check and the map write.
      if (!tryReservePreparedName(input.repoRoot, candidate)) continue;
      branch = candidate;
      workspacePath = candidatePath;
      // Hold the name until create inserts a row for it, so a second prepare
      // arriving before that create picks something else.
      break;
    }
  }
  if (!branch || !workspacePath) {
    throw new GitError({
      code: "WORKSPACE_ALREADY_EXISTS",
      message:
        "prepareWorkspaceCreate: couldn't reserve a unique workspace name. Retry.",
    });
  }
  return { workspaceId, path: workspacePath, repoSlug, branch, number };
}

export function createWorkspace(
  input: CreateWorkspaceInput,
  internal?: InternalCreateWorkspaceOptions,
): Promise<CreatedWorkspace> {
  const ownershipError = localWorkspaceCreationError(input);
  if (ownershipError) return Promise.reject(ownershipError);
  // Prepared creates have a stable renderer-announced id. Register the flight
  // before the first async repo/fetch read so timeout recovery can prove that a
  // rowless create is still running, and duplicate submissions join the exact
  // same operation instead of racing on the announced branch/path.
  const create = () => {
    const root = normalizePathForCompare(path.resolve(input.repoRoot));
    if (repairingRepositories.has(root))
      return Promise.reject(new GitError({ code: "VALIDATION_FAILED", message: "Workspace lifecycle operation in progress" }));
    const pending = withGitActivity(() => makingCheckout(() => createWorkspaceInner(input, internal)), () => path.join(realpathSync(input.repoRoot), ".git"));
    creatingWorkspaces.set(pending, root);
    return pending.finally(() => creatingWorkspaces.delete(pending));
  };
  return input.preparedId
    ? withWorkspaceLifecycleFlight(input.preparedId, "create", create)
    : create();
}

async function createWorkspaceInner(
  input: CreateWorkspaceInput,
  internal?: InternalCreateWorkspaceOptions,
): Promise<CreatedWorkspace> {
  const automationOff = input.automation === "off";
  if (automationOff) {
    if (
      internal || input.setupScript || input.copyPaths?.length || input.symlinkPaths?.length ||
      input.basePullRequest || input.continueSource || input.preparedBranch ||
      input.optimisticChatId || input.allowAutoSetup || input.runRepoScripts === true ||
      (input.kind !== undefined && input.kind !== "code") || input.placement === "cloud" ||
      (input.hostOperation !== undefined && !input.preparedId)
    ) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: "createWorkspace: this request needs repository automation, which is off on this host",
      });
    }
    input = { ...input, runRepoScripts: false, allowAutoSetup: false };
  } else if (input.hostOperation || input.continues) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "createWorkspace: a host operation marker is for host creates only",
    });
  }
  if (!(await isRepo(input.repoRoot))) {
    throw new GitError({
      code: "NOT_A_REPO",
      message: `createWorkspace: ${input.repoRoot} is not a git repository`,
    });
  }
  // Host mode reserves only the id (so a crash can be matched to its journal);
  // its branch is always allocated here.
  if (!automationOff && Boolean(input.preparedId) !== Boolean(input.preparedBranch)) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message:
        "createWorkspace: preparedId and preparedBranch must be supplied together",
    });
  }
  const canonicalId = internal?.canonicalId?.toLowerCase() ?? null;
  if (
    canonicalId !== null &&
    (canonicalId !== internal!.canonicalId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        canonicalId,
      ))
  ) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "Cloud workspace copy identity is invalid",
    });
  }
  if (canonicalId && getWorkspaceByCanonicalId(canonicalId)) {
    throw new GitError({
      code: "WORKSPACE_ALREADY_EXISTS",
      message: "Cloud workspace copy identity already exists on this device",
    });
  }
  if (!(await refExists(input.repoRoot, "HEAD")) &&
      !(await repoHasRemote(input.repoRoot, resolveRepoGit(input.repoRoot).remote))) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: NO_COMMITS_MESSAGE,
    });
  }
  const proposed = input.repoSlug || projectForRoot(input.repoRoot)?.repoSlug ||
    repoSlugFromOriginUrl(await readOriginUrl(input.repoRoot));
  const repoSlug = input.placement === "cloud" || automationOff ? proposed : workspaceRepoSlug(input.repoRoot, proposed);
  // repoSlug is joined into worktreesRoot(). A caller-supplied
  // "../../etc" (relay forwards it raw) would escape. Constrain to the same
  // shape repoSlugFromOriginUrl emits (lowercase alnum + hyphen) — rejecting
  // separators, dots and traversal — and assert containment below as a backstop.
  if (!/^[a-z0-9][a-z0-9-]*$/.test(repoSlug) || repoSlug.includes("..")) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `createWorkspace: invalid repoSlug "${repoSlug}" (expected ^[a-z0-9][a-z0-9-]*$)`,
    });
  }
  const kind: WorkspaceKind = input.kind === "design" ? "design" : "code";
  const placement = input.placement === "cloud" ? "cloud" : "local";
  const organizationId = input.organizationId?.trim() || null;
  if (placement === "cloud" && !organizationId) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "Cloud workspaces must belong to an organization",
    });
  }
  // Phase timings, logged on success below. Create sits on a renderer RPC with
  // a finite budget; when it runs long in the field, this line in the log store
  // says WHICH phase ate the time (fetch/base, checkout, seed scan, file hooks)
  // instead of leaving a bare "Request timeout: WORKSPACE_REQUEST" to guess at.
  const tStart = Date.now();
  // Resolve where the new worktree forks from. `baseRef` is the start point
  // (e.g. "origin/main" when a remote exists); `baseBranch` is the plain branch
  // name we persist + export. See resolveWorktreeBase.
  const { baseRef, baseBranch, push: pushTarget, pullRequest, download } =
    await resolveWorktreeBase(input, internal);
  const tBase = Date.now();
  // baseRef is a bare positional to `git worktree add`. A value starting
  // with "-" would be parsed as a flag (option injection); a NUL is rejected too.
  // ("origin/main" is fine — a slash is allowed.)
  if (baseRef !== null) assertSafeGitRef(baseRef, "baseRef");
  // A prepared branch (prepareWorkspaceCreate) is reused verbatim — the
  // renderer already shows it as the workspace name. Shape-validated: only
  // the generator's own format is accepted, never an arbitrary ref.
  if (input.preparedBranch && !isPreparedBranch(input.preparedBranch)) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `createWorkspace: invalid prepared branch "${input.preparedBranch}"`,
    });
  }
  // A prepared id (prepareWorkspaceCreate) is reused verbatim — the renderer
  // already navigated to its path. Validate the SHAPE and re-derive the path
  // from it; the caller never supplies a path. A fresh create generates here.
  let workspaceId: string;
  if (input.preparedId) {
    if (!WORKSPACE_ID_RE.test(input.preparedId)) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: `createWorkspace: invalid prepared workspace id "${input.preparedId}"`,
      });
    }
    if (getWorkspaceById(input.preparedId)) {
      throw new GitError({
        code: "WORKSPACE_ALREADY_EXISTS",
        message: `createWorkspace: workspace ${input.preparedId} already exists`,
      });
    }
    workspaceId = input.preparedId;
  } else {
    workspaceId = generateWorkspaceId(input.prompt);
  }
  // The number prepare announced (its reservation), or a new one. A failed
  // create leaves the number spent: numbers are never handed out twice.
  const number = reserveWorkspaceNumber(workspaceId, organizationId);
  const branch =
    input.preparedBranch ??
    (await allocateWorkspaceBranch(input.repoRoot, repoSlug, number, undefined,
      input.uniqueBranch && workspaceId.slice("ws_".length, "ws_".length + 6)));
  const workspacePath = managedWorkspacePath(input.repoRoot, repoSlug, branch);

  // Sanity: branch should be unique. The 4-char hex suffix means a
  // collision is ~1/65k per adj-noun pair — vanishingly rare, but
  // we'd rather catch it early than fail mid-`git worktree add`.
  if (getWorkspaceByBranch(input.repoRoot, branch)) {
    throw new GitError({
      code: "WORKSPACE_ALREADY_EXISTS",
      message: `Generated branch ${branch} collides with an existing workspace. Retry.`,
    });
  }
  if (await refExists(input.repoRoot, `refs/heads/${branch}`)) {
    throw new GitError({
      code: "WORKSPACE_ALREADY_EXISTS",
      message: `Branch ${branch} already exists. Create the workspace again for a fresh name.`,
    });
  }
  // Ensure only the repository container exists. `git worktree add` creates
  // the final component itself; prepare is metadata-only and never owns an
  // existing directory, even an empty one.
  if (automationOff) hostContainment(workspacePath);
  await mkdir(path.dirname(workspacePath), { recursive: true });
  if (automationOff) hostContainment(workspacePath);
  // A directory can appear after prepare. Never populate it and later remove
  // it as "our" worktree merely because it happens to be empty; its ownership
  // is unknown and the caller can safely prepare a fresh human name.
  if (existsSync(workspacePath)) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `createWorkspace: target folder ${workspacePath} is already occupied`,
      remediation:
        "Keep that folder; create the workspace again for a fresh name.",
    });
  }

  // Resolve the background setup command before mutating Git. A settings/read
  // failure therefore cannot strand an unregistered linked worktree. Design-
  // at-birth creates resolve setup like any other workspace: design is a mode
  // of the same full checkout, and its live-data story (dev servers next to
  // the canvas) depends on installs running — they write gitignored paths,
  // which the design lock deliberately leaves writable.
  const setupCommand =
    input.runRepoScripts === false || baseRef === null
      ? null
      : await resolveSetupCommand({
          repoRoot: input.repoRoot,
          setupScript: input.setupScript,
          inlineCommand:
            resolveRepoScript(input.repoRoot, "setup") || undefined,
          allowAutoSetup: input.allowAutoSetup,
        });

  // Setup resolution above can await settings/filesystem work. Revalidate every
  // durable identity immediately before the synchronous SQLite reservation so
  // another create/adopt cannot win that window and leave duplicate rows.
  if (getWorkspaceById(workspaceId)) {
    throw new GitError({
      code: "WORKSPACE_ALREADY_EXISTS",
      message: `Workspace ${workspaceId} was created concurrently. Create again for a fresh name.`,
    });
  }
  if (canonicalId && getWorkspaceByCanonicalId(canonicalId)) {
    throw new GitError({
      code: "WORKSPACE_ALREADY_EXISTS",
      message: "Cloud workspace copy identity was created concurrently",
    });
  }
  if (getWorkspaceByBranch(input.repoRoot, branch)) {
    throw new GitError({
      code: "WORKSPACE_ALREADY_EXISTS",
      message: `Branch ${branch} was registered concurrently. Create again for a fresh name.`,
    });
  }
  if (getWorkspaceByPath(workspacePath) || existsSync(workspacePath)) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `createWorkspace: target folder ${workspacePath} became occupied`,
      remediation:
        "Keep that folder; create the workspace again for a fresh name.",
    });
  }

  const now = Date.now();
  const workspace: Workspace = {
    id: workspaceId,
    ...(canonicalId ? { canonicalId } : {}),
    kind,
    organizationId,
    placement,
    number,
    title: null,
    repoSlug: placement === "cloud" || automationOff ? repoSlug : workspaceRepoSlug(input.repoRoot, repoSlug),
    repoRoot: input.repoRoot,
    branch,
    baseBranch,
    path: workspacePath,
    status: pullRequest ? "in-review" : "in-progress",
    createdAt: now,
    archivedAt: null,
    stashRef: null,
    archivedHead: null,
    archiveSnapshot: null,
    // A continued pull request opens linked, so its Review loads at once and
    // Create PR never offers a duplicate.
    prNumber: pullRequest?.number ?? null,
    prState: null,
    prUrl: pullRequest?.url ?? null,
    // Preserve the legacy Design-kind creation contract: ignore old optimistic
    // agent fields here. Shared Code/Design conversation identity is bound by
    // the normal session lifecycle, independently of workspace view kind.
    agentId: kind === "code" ? (input.agentId ?? null) : null,
    lastActiveAt: now,
    setupState: setupCommand ? "running" : null,
  };
  const createJournal: WorkspaceLifecycleJournal = {
    workspaceId,
    operation: "create",
    phase: "prepared",
    sourcePath: workspacePath,
    targetPath: workspacePath,
    sourceBranch: branch,
    targetBranch: branch,
    createFrom: baseRef,
    archiveSnapshot: null,
    archivedHead: null,
    adaptations: [],
    payload: {
      copyPaths: input.copyPaths ?? [],
      symlinkPaths: input.symlinkPaths ?? [],
      seedFiles: input.runRepoScripts !== false && baseRef !== null && !internal?.ownFilesToCopy,
      ...(kind === "code" && input.optimisticChatId
        ? { optimisticChatId: input.optimisticChatId }
        : {}),
    },
    includeBranch: baseRef !== null,
    startedAt: now,
  };
  const provisionPaths = [
    ...new Set([...(input.copyPaths ?? []), ...(input.symlinkPaths ?? [])]),
  ];
  insertWorkspaceWithLifecycle(
    workspace,
    createJournal,
    {
      ...(provisionPaths.length > 0
        ? { [PROVISION_PATHS_META_KEY]: JSON.stringify(provisionPaths) }
        : {}),
      ...(automationOff && input.hostOperation
        ? {
            [HOST_OPERATION_META_KEY]: JSON.stringify({
              operationId: input.hostOperation.operationId,
              workspaceId: input.hostOperation.workspaceId,
            }),
          }
        : {}),
    },
  );
  // The row now owns the name; the in-memory hold is redundant. Released here
  // rather than in a finally: if this create fails later, rollback deletes the
  // row, and the TTL returns the name to the pool on its own.
  releasePreparedName(input.repoRoot, branch);

  // Create the branch as its own atomic Git step. This proves ownership before
  // rollback is ever allowed to delete it: `worktree add -b` can fail because
  // another process created the same branch, and blindly deleting after that
  // failure would destroy the other process's branch. `--no-track` keeps a
  // remote start point from becoming the workspace branch's upstream.
  let startCommit: string | undefined;
  let branchCreated = false;
  const provisionContext: InternalWorkspaceProvisionContext | null = internal
    ? {
        workspaceId,
        canonicalId,
        repoRoot: input.repoRoot,
        workspacePath,
        baseCommit: internal.exactBaseCommit ?? null,
      }
    : null;
  try {
    await internal?.capture?.(provisionContext!);
    if (baseRef !== null) {
      const origin = internal?.branchOrigin;
      startCommit = await createOwnedWorkspaceBranch({
        repoRoot: input.repoRoot,
        workspaceId,
        branch,
        startPoint: origin ?? baseRef,
      });
      branchCreated = true;
      if (origin && origin !== baseRef)
        await advanceOwnedWorkspaceBranch({ repoRoot: input.repoRoot, workspaceId, branch, from: origin, to: baseRef });
      if (pushTarget) await setWorkspacePushTarget(input.repoRoot, branch, pushTarget);
      updateWorkspaceLifecyclePhase(workspaceId, "branch-created");
    }
    if (baseRef === null) await addUnbornWorktree(input.repoRoot, branch, workspacePath);
    else await runWorktreeRegistryMutation(input.repoRoot, ["worktree", "add", workspacePath, branch]);
    updateWorkspaceLifecyclePhase(workspaceId, "worktree-created");
  } catch (err) {
    const rolledBack = await safeRollback(
      input.repoRoot,
      workspacePath,
      workspaceId,
      branch,
      branchCreated ? branch : undefined,
    );
    if (!rolledBack) {
      throw new GitError({
        code: "GIT_COMMAND_FAILED",
        message: `Couldn't safely roll back the incomplete workspace at ${workspacePath}`,
        cause: err,
        remediation:
          "The hidden recovery record was retained. Close processes using the folder and restart Zeros to finish cleanup.",
      });
    }
    throw err;
  }
  const tAdd = Date.now();

  // Files-to-copy: seed gitignored files (.env*, …) from the
  // main checkout into the new worktree. LOCAL creates only — a remote create
  // (runRepoScripts === false) skips it, since the patterns come from repo
  // settings / a committed .worktreeinclude and we don't let a paired device
  // trigger a settings-driven file copy (mirrors the setupCommand gate below).
  // Applies to EVERY create regardless of initial mode: a design-at-birth
  // workspace is the same full checkout (its live-data use case needs .env +
  // .worktreeinclude seeding exactly like code), and seeded files are
  // untracked, so the design lock below never covers them.
  let seedPaths: string[] = [];
  let seedDeferred: string[] = [];
  let seedScanComplete = true;
  let tSeeds = tAdd;
  try {
    if (createJournal.payload.seedFiles) {
      const ftc = await resolveFilesToCopy(input.repoRoot);
      for (const w of ftc.warnings) console.warn(`[worktree] ${w}`);
      const explicit = new Set(input.copyPaths ?? []);
      seedPaths = ftc.paths.filter((p) => !explicit.has(p));
      seedDeferred = ftc.deferredPaths.filter((p) => !explicit.has(p));
      seedScanComplete = ftc.complete;
      // Same visibility as seedWorktreeFiles: the log store should always show
      // WHAT files-to-copy decided for a create, so "my .env wasn't copied"
      // reports are diagnosable from logs alone.
      console.log(
        `[worktree] files-to-copy (${ftc.source}) for ${workspaceId}: ` +
          (seedPaths.length > 0
            ? `seeding ${seedPaths.length} file(s)`
            : "nothing to seed"),
      );
    }
    tSeeds = Date.now();

    // Run post-create FILE provisioning ONLY (copy / symlink / seed). The
    // setup command runs in the background. Explicit provisioning remains
    // transactional: failure rolls back the hidden checkout.
    if (!automationOff) await runSetupHooks({
      workspaceId,
      worktreePath: workspacePath,
      repoRoot: input.repoRoot,
      baseBranch,
      copyPaths: input.copyPaths,
      seedPaths,
      symlinkPaths: input.symlinkPaths,
    });
    // Durably record what we seeded, so archive force-adds these even if the
    // patterns that chose them are edited away before the workspace is
    // archived. Cross-tool safe: a path the hooks skipped (already present from
    // the branch checkout, or a vanished source) is simply one more entry for
    // `git add -f`, which no-ops when the file isn't there.
    addProvisionPaths(workspaceId, seedPaths);
    if (internal?.provision) {
      await internal.provision(provisionContext!);
    }
    if (kind === "design") {
      // Design-at-birth: the identical checkout opens on the design surface.
      // Resolve WHICH folder is the design folder (the `[design] directory`
      // pointer + committed-marker recognition, non-strict so create always
      // succeeds), initialize the portable design document as uncommitted
      // work, then publish
      // its semantic identity for Zeros' actor-scoped authority. Nothing is
      // made read-only on the shared checkout: terminals, dev servers, and
      // other applications continue to see an ordinary worktree.
      const designDir = await resolveDesignDirectoryForEnter(
        { path: workspacePath, repoRoot: input.repoRoot },
        { strict: false },
      );
      await ensureDesignDocumentInitialized(workspacePath, designDir);
      // The first-use "<repo> - Design" folder is intentionally uncommitted,
      // so Git cannot rediscover it during archive/restore or engine restart.
      // Persist the same sticky identity mode-entry uses until the user commits
      // the marker (at which point repository evidence becomes authoritative).
      await rememberRecognizedDesignDirectories(workspacePath, [designDir]);
    } else if (!automationOff || !input.hostOperation) {
      // The headless host never admits Desktop Design or a code agent with
      // workspace tools. Do not load personal Design settings there. Desktop
      // code-mode creates resolve the same identity when the base branch
      // already carries a design folder. Provider admission—not a shared ACL—
      // applies the territorial boundary to each Zeros code agent.
      await fenceWorkspaceDesignDirectoryIfPresent({
        path: workspacePath,
        repoRoot: input.repoRoot,
      });
    }
    if (internal?.beforePublish) {
      // Keep recovery below work-applied until the portable record import and
      // journal removal commit atomically. A crash before this transaction
      // rolls the hidden checkout back instead of exposing a file-only copy.
      finishWorkspaceLifecycle(workspaceId, {}, () =>
        internal.beforePublish!(provisionContext!),
      );
    } else {
      updateWorkspaceLifecyclePhase(workspaceId, "work-applied");
    }
  } catch (err) {
    if (existsSync(workspacePath)) {
      // Remove ACLs that may remain from an older build before rollback.
      if (kind === "design") {
        await unlockLegacyDesignWorkspaceLock(workspacePath).catch(() => {});
      } else {
        await unfenceDesignDirectory(workspacePath).catch(() => {});
      }
    }
    const rolledBack = await safeRollback(
      input.repoRoot,
      workspacePath,
      workspaceId,
      branch,
      branchCreated ? branch : undefined,
    );
    if (!rolledBack) {
      throw new GitError({
        code: "GIT_COMMAND_FAILED",
        message: `Couldn't safely roll back the incomplete workspace at ${workspacePath}`,
        cause: err,
        remediation:
          "The hidden recovery record was retained. Close processes using the folder and restart Zeros to finish cleanup.",
      });
    }
    throw err;
  }

  // Guaranteed seeding: if the scan was cut short (cold-disk timeout / git
  // error) or the match set overflowed the sync cap, finish it in the
  // background. Registered only AFTER the hooks above succeeded, so a rolled-
  // back workspace never gets a late pass. The setup script / run-on-create
  // actions gate on whenSeedingSettled(), so they still see the complete set.
  if (
    input.runRepoScripts !== false &&
    (!seedScanComplete || seedDeferred.length > 0)
  ) {
    console.log(
      `[worktree] seed scan for ${workspaceId} ${
        seedScanComplete
          ? `overflowed the sync cap (${seedDeferred.length} deferred)`
          : "was cut short"
      } — completing seeding in the background`,
    );
    scheduleLateSeedPass({
      workspaceId,
      repoRoot: input.repoRoot,
      worktreePath: workspacePath,
      rescan: !seedScanComplete,
      deferred: seedDeferred,
      explicit: new Set(input.copyPaths ?? []),
    });
  }

  // Publish the row only after checkout + required synchronous provisioning
  // completed. The row and create journal transition atomically in SQLite.
  writeWorktreeSeed(workspace);
  if (!internal?.beforePublish) finishWorkspaceLifecycle(workspaceId, {});
  await clearWorkspaceBranchOwnershipMarker(input.repoRoot, workspaceId);

  if (download) void download.result.then(() => setTimeout(() => void cleanTemporaryPacks(input.repoRoot), 5_000).unref());
  const tEnd = Date.now();
  console.log(
    `[worktree] created ${workspaceId} in ${tEnd - tStart}ms ` +
      `(base=${tBase - tStart}ms, add=${tAdd - tBase}ms, ` +
      `seed-scan=${tSeeds - tAdd}ms, hooks=${tEnd - tSeeds}ms)`,
  );
  if (placement === "local") refreshIndexLater(workspaceId, workspacePath);

  return {
    workspaceId,
    branch,
    path: workspacePath,
    status: workspace.status,
    ...(download && !download.refreshed && baseRef && startCommit
      ? { baseRefresh: rememberBaseRefresh(getWorkspaceById(workspaceId) ?? workspace, download, baseRef, startCommit) } : {}),
    number,
    setupCommand,
    ...(automationOff ? { automation: "off" as const } : {}),
  };
}

export interface WorkspaceLifecycleRecoveryResult {
  recovered: number;
  failed: number;
}

/** Starts that try to finish an interrupted operation before Zeros leaves it. */
const RECOVERY_STARTS = 3;

/** No start could finish this operation. Folder, workspace and chats stay. A
 * restore that left no folder ends, so its workspace is archived (or missing)
 * like any other and can be restored or deleted again. Everything else keeps
 * its journal: a restore, archive or delete goes on from there when somebody
 * asks for it, and an unfinished create stays out of the lists. */
function leaveInterruptedLifecycle(entry: WorkspaceLifecycleJournal, row: Workspace): string {
  const { operation, targetPath } = getWorkspaceLifecycle(row.id) ?? entry;
  const folder = targetPath ?? row.path;
  let absent = false;
  try { absent = workspacePathIsAbsent(folder); } catch { /* It can't be looked at, so it counts as there. */ }
  if (operation === "restore" && absent) clearWorkspaceLifecycle(row.id);
  return absent ? "" : ` ${folder} was kept.`;
}

/** Roll every durable lifecycle intent forward before any workspace list or
 * archive-ref retention janitor runs. Operations are deliberately idempotent:
 * filesystem/Git work may already have completed even when its phase write did
 * not. A failed recovery keeps its journal + snapshot for the next startup or
 * explicit retry; it is never "cleaned up" into data loss. After
 * RECOVERY_STARTS failures no further start tries it. */
export async function reconcileInterruptedWorkspaceLifecycles(
  repoTaskBoundaryFactory?: RepoTaskBoundaryFactory,
): Promise<WorkspaceLifecycleRecoveryResult> {
  let entries: WorkspaceLifecycleJournal[];
  try {
    entries = listWorkspaceLifecycles();
  } catch {
    return { recovered: 0, failed: 0 };
  }
  let recovered = 0;
  let failed = 0;
  for (const entry of entries) {
    const row = getWorkspaceById(entry.workspaceId);
    if (!row) {
      clearWorkspaceLifecycle(entry.workspaceId);
      continue;
    }
    const failures = workspaceRecoveryFailures(entry);
    if (failures >= RECOVERY_STARTS) continue;
    try {
      await recoverWorkspaceLifecycleEntry(entry, row, repoTaskBoundaryFactory);
      recovered++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setWorkspaceRecoveryFailures(row.id, failures + 1);
      if (failures + 1 >= RECOVERY_STARTS) {
        const kept = leaveInterruptedLifecycle(entry, row);
        console.warn(
          `[worktree] lifecycle recovery stopped for ${entry.operation} ${row.id} after ${RECOVERY_STARTS} starts: ${message}${
            /[.!?]$/.test(message) ? "" : "."
          }${kept}`,
        );
        continue;
      }
      failed++;
      // The journal is retained for the next startup; say how to unblock it.
      const remediation = isGitError(err) ? err.remediation : undefined;
      console.error(
        `[worktree] lifecycle recovery failed for ${entry.operation} ${entry.workspaceId}: ${message}${
          remediation ? ` (${remediation})` : ""}`,
      );
    }
  }
  return { recovered, failed };
}

/** Recovers one journaled lifecycle for its workspace row: rolls a create
 * forward or back, or finishes an archive, restore or delete. Throws when the
 * recovery could not complete; the journal is then kept for a later retry.
 * Callers decide which entries may be recovered at all. */
export async function recoverWorkspaceLifecycleEntry(
  entry: WorkspaceLifecycleJournal,
  row: Workspace,
  repoTaskBoundaryFactory?: RepoTaskBoundaryFactory,
): Promise<void> {
  await clearLeftIndexLocks([row.repoRoot]);
  switch (entry.operation) {
    case "create": {
      const targetPath = entry.targetPath ?? entry.sourcePath;
      const targetBranch = entry.targetBranch ?? entry.sourceBranch;
      const validCheckout =
        existsSync(targetPath) &&
        (await managedCheckoutIdentityMatches({
          ...row,
          path: targetPath,
          branch: targetBranch,
        }));
      const branchOwned = entry.includeBranch ? targetBranch : undefined;
      if (!validCheckout || entry.phase !== "work-applied") {
        const rolledBack = await safeRollback(
          row.repoRoot,
          targetPath,
          row.id,
          targetBranch,
          branchOwned,
        );
        if (!rolledBack) {
          throw new GitError({
            code: "GIT_COMMAND_FAILED",
            message: `Create rollback is still pending for ${row.id}`,
            remediation:
              "Close processes using the workspace folder, then restart Zeros to retry recovery.",
          });
        }
        break;
      }
      // Default files-to-copy is idempotent and never clobbers files already
      // present. Explicit copy/symlink hooks may not be, so recovery leaves
      // an already-created checkout untouched rather than replaying them.
      if (entry.payload.seedFiles === true) {
        await seedWorktreeFiles({
          workspaceId: row.id,
          repoRoot: row.repoRoot,
          worktreePath: targetPath,
        });
      }
      writeWorktreeSeed(row);
      finishWorkspaceLifecycle(row.id, {});
      await clearWorkspaceBranchOwnershipMarker(row.repoRoot, row.id);
      break;
    }
    case "archive":
      await archiveWorkspaceInner(
        {
          workspaceId: row.id,
          stashUncommitted: true,
          // Whoever archived it is gone, and nobody else's rights may run a script there.
          ...(hostWorkspacesRoot() ? { runScript: null } : {}),
        },
        undefined,
        undefined,
        repoTaskBoundaryFactory,
      );
      break;
    case "restore":
      await restoreWorkspaceInner(row.id);
      break;
    case "delete":
      if (
        entry.payload.snapshotOnly === true &&
        row.archiveSnapshot &&
        row.archivedAt != null
      ) {
        await deleteWorkspaceSnapshot({
          workspaceId: row.id,
          archiveSnapshot: row.archiveSnapshot,
          archivedAt: row.archivedAt,
        });
      } else
        await deleteWorkspaceInner({
          workspaceId: row.id,
          includeBranch: entry.includeBranch,
        });
      break;
  }
}

/** Compatibility entrypoint for archive maintenance. Refs share the repository
 * across independent instance databases, so absence from this DB is never
 * permission to delete one. Retain recovery snapshots after restore as well.
 * Repin surviving objects from our durable records, without replacing an
 * existing ref (which may belong to an in-flight archive). Explicit deletion
 * owns removal. The legacy return value counts removals and is always zero. */
export async function pruneOrphanArchiveSnapshots(
  options: { signal?: AbortSignal } = {},
): Promise<number> {
  let workspaces: Workspace[];
  let lifecycles: WorkspaceLifecycleJournal[];
  try {
    workspaces = listWorkspacesFromDb().filter((workspace) => workspace.placement !== "cloud");
    lifecycles = listWorkspaceLifecycles();
  } catch {
    return 0;
  }
  const pending = new Map(
    lifecycles.map((entry) => [entry.workspaceId, entry]),
  );
  // Every workspace ever archived keeps its snapshot: list each repository's
  // pins once instead of starting one
  // Git process per saved snapshot. An unreadable repository retries next boot.
  const pins = new Map<string, Set<string> | null>();
  const savedIn = workspaces.filter(
    (workspace) =>
      pending.get(workspace.id)?.archiveSnapshot ?? workspace.archiveSnapshot,
  );
  for (const repoRoot of new Set(savedIn.map((ws) => ws.repoRoot))) {
    if (options.signal?.aborted) return 0;
    pins.set(
      repoRoot,
      await runGit(
        repoRoot,
        ["for-each-ref", "--format=%(refname)", "refs/zeros/archive/"],
        { readOnly: true, timeoutMs: 10_000, signal: options.signal },
      ).then(
        ({ stdout }) =>
          new Set(
            stdout
              .split("\n")
              .map((ref) => ref.trim())
              .filter(Boolean),
          ),
        () => null,
      ),
    );
  }
  for (const workspace of workspaces) {
    if (options.signal?.aborted) break;
    if (
      workspaceLifecycleFlights.has(workspace.id) ||
      snapshotMaintenance.has(workspace.id)
    )
      continue;
    // A user can restore/discard/delete while the repository listing awaits
    // disk. Re-read the durable owner before acquiring its maintenance flight.
    const current = getWorkspaceById(workspace.id);
    if (!current || current.placement === "cloud" || current.repoRoot !== workspace.repoRoot) continue;
    const journal = getWorkspaceLifecycle(workspace.id);
    if (journal?.operation === "delete") continue;
    const snapshot = journal?.archiveSnapshot ?? current.archiveSnapshot;
    if (!snapshot) continue;
    const pinned = pins.get(workspace.repoRoot);
    if (!pinned || pinned.has(archiveSnapshotRef(workspace.id))) continue;
    // Compare-and-create: an existing pin wins. Never follow a symbolic ref
    // into a user branch, including a dangling ref omitted by the listing.
    const pin = runGit(workspace.repoRoot, [
      "update-ref", "--no-deref", archiveSnapshotRef(workspace.id), snapshot, "",
    ], { timeoutMs: 10_000, signal: options.signal })
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        snapshotMaintenance.delete(workspace.id);
      });
    snapshotMaintenance.set(workspace.id, pin);
    await pin;
  }
  return 0;
}

/** Drop stale branch-ownership proofs, and a finished fork's saved files, for this instance's Local workspaces.
 * Shared repositories may contain another instance's in-progress proofs: an
 * absent row is never permission to remove one. */
export async function pruneOrphanWorkspaceBranchOwnershipRefs(
  options: { signal?: AbortSignal } = {},
): Promise<number> {
  let workspaces: Workspace[];
  try {
    workspaces = listWorkspacesFromDb().filter((workspace) => workspace.placement !== "cloud");
  } catch {
    return 0;
  }
  // A repository with no owned workspace cannot contain a proof we may prune.
  const repoRoots = new Set(workspaces.map((workspace) => workspace.repoRoot).filter(Boolean));
  let dropped = 0;
  for (const repoRoot of repoRoots) {
    if (options.signal?.aborted) break;
    let refs: string[];
    try {
      const { stdout } = await runGit(repoRoot, [
        "for-each-ref", "--format=%(refname) %(objectname)",
        "refs/zeros/create/", "refs/zeros/restore/", "refs/zeros/fork/",
      ], { readOnly: true, timeoutMs: 10_000, signal: options.signal });
      refs = stdout.split("\n");
    } catch {
      continue;
    }
    for (const line of refs) {
      if (options.signal?.aborted) break;
      const match = /^(refs\/zeros\/(?:create|restore|fork)\/(.+)) ([0-9a-f]{40,64})$/.exec(line.trim());
      if (!match) continue;
      const [, ref, workspaceId, objectId] = match;
      const current = getWorkspaceById(workspaceId);
      if (!current || current.placement === "cloud" || current.repoRoot !== repoRoot ||
          getWorkspaceLifecycle(workspaceId) || workspaceLifecycleFlights.has(workspaceId) ||
          snapshotMaintenance.has(workspaceId)) continue;
      // Compare-and-delete protects a ref replaced since the listing. Lifecycle
      // admission joins the exact maintenance flight before creating a new one.
      const pruning = runGit(repoRoot, ["update-ref", "--no-deref", "-d", ref, objectId], {
        timeoutMs: 10_000, signal: options.signal,
      }).then(() => { dropped++; }, () => {}).finally(() => {
        snapshotMaintenance.delete(workspaceId);
      });
      snapshotMaintenance.set(workspaceId, pruning);
      await pruning;
    }
  }
  if (dropped > 0) {
    console.log(
      `[zeros] pruned ${dropped} orphan workspace branch ownership ref(s)`,
    );
  }
  return dropped;
}

/** Tear down a partially-created workspace. Returns false instead of guessing
 * when Git/filesystem ownership or removal cannot be proved; the hidden row
 * and journal then remain available for a later recovery pass. */
async function safeRollback(
  repoRoot: string,
  worktreePath: string,
  workspaceId: string,
  expectedBranch: string,
  branchToDelete?: string,
): Promise<boolean> {
  const lifecycle = getWorkspaceLifecycle(workspaceId);
  const workspace = getWorkspaceById(workspaceId);
  if (
    !workspace ||
    normalizePathForCompare(path.resolve(workspace.path)) !==
      normalizePathForCompare(path.resolve(worktreePath)) ||
    workspace.branch !== expectedBranch
  ) {
    return false;
  }
  let phaseProvesCheckout =
    lifecycle?.operation === "create" &&
    (lifecycle.phase === "worktree-created" ||
      lifecycle.phase === "work-applied");
  // Never recursively remove an unregistered path. It may have appeared after
  // prepare and belong to another process/user. A matching Git registration is
  // the ownership proof that permits filesystem cleanup.
  let ownsWorktree = false;
  let registrationReadSucceeded = false;
  try {
    const registrations = await listWorktreeRegistrations(repoRoot, {
      strict: true,
    });
    registrationReadSucceeded = true;
    const registrationMatches =
      registrations.get(normalizePathForCompare(worktreePath)) ===
      expectedBranch;
    if (registrationMatches && existsSync(worktreePath)) {
      // A stale common-dir entry can survive while an unrelated repository
      // replaces the human-readable folder. Parent registration alone must
      // never authorize recursive removal of that replacement.
      if (!(await managedCheckoutIdentityMatches(workspace))) return false;
    }
    ownsWorktree = registrationMatches;
  } catch {
    /* fail closed: preserve an unproven directory */
  }
  if (ownsWorktree) {
    // Persist the ownership proof before asking Git to remove anything. If Git
    // unregisters the worktree and then hits a filesystem error, the next
    // recovery pass must not mistake the surviving folder for an unrelated
    // pre-create path and discard the only recovery record.
    if (!phaseProvesCheckout) {
      try {
        updateWorkspaceLifecyclePhase(workspaceId, "worktree-created");
        phaseProvesCheckout = true;
      } catch {
        return false;
      }
    }
    if (existsSync(worktreePath)) {
      // Remove ACLs that may remain from an older build before deletion.
      try {
        if (workspace.kind === "design") {
          await unlockLegacyDesignWorkspaceLock(worktreePath);
        } else {
          await unfenceDesignDirectory(worktreePath);
        }
      } catch {
        return false;
      }
    }
    try {
      await runWorktreeRegistryMutation(repoRoot, [
        "worktree",
        "remove",
        "--force",
        worktreePath,
      ]);
    } catch {
      // A checkout folder can disappear after Git registered it. Verify only
      // this operation's exact registration below; never repository-wide prune
      // entries owned by another Zeros/dev/tool instance.
      if (existsSync(worktreePath)) return false;
    }
  }
  // Retain the hidden row + journal unless Git proved ownership and the owned
  // checkout is now gone. Deleting the only recovery record while a permission-
  // blocked directory/registration survives would manufacture an orphan.
  if (!registrationReadSucceeded) return false;
  if (!ownsWorktree && phaseProvesCheckout && existsSync(worktreePath)) {
    return false;
  }
  if (ownsWorktree) {
    if (existsSync(worktreePath)) return false;
    try {
      const registrations = await listWorktreeRegistrations(repoRoot, {
        strict: true,
      });
      if (
        registrations.get(normalizePathForCompare(worktreePath)) ===
        expectedBranch
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  if (branchToDelete) {
    try {
      if (
        (await deleteOwnedWorkspaceBranch(
          repoRoot,
          workspaceId,
          branchToDelete,
        )) === "mismatch"
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  const optimisticChatId =
    typeof lifecycle?.payload.optimisticChatId === "string"
      ? lifecycle.payload.optimisticChatId
      : null;
  if (optimisticChatId) {
    // The id is local-renderer supplied, so clamp deletion to the exact
    // announced workspace folder. Never let a malformed request name an
    // unrelated existing chat.
    const chat = getChat(optimisticChatId);
    if (chat?.folder === worktreePath) {
      try {
        deleteChatIfUnused(optimisticChatId, false);
      } catch {
        return false;
      }
    }
  }
  // Before the row: nothing else may delete the ref of a workspace this instance doesn't know.
  await deleteForkSnapshotRef(repoRoot, workspaceId);
  try {
    deleteWorkspaceRow(workspaceId);
  } catch {
    return false;
  }
  if (getWorkspaceById(workspaceId)) return false;
  removeWorktreeSeed(worktreePath); // drop the app-data seed (internally guarded)
  return true;
}

/** Shared fail-closed create rollback for cross-tool/from-branch creation.
 * Returns false when ownership/removal cannot be verified; in that case the
 * hidden row + journal remain available for startup recovery. */
export function rollbackIncompleteWorkspace(args: {
  repoRoot: string;
  worktreePath: string;
  workspaceId: string;
  expectedBranch: string;
  branchToDelete?: string;
}): Promise<boolean> {
  return safeRollback(
    args.repoRoot,
    args.worktreePath,
    args.workspaceId,
    args.expectedBranch,
    args.branchToDelete,
  );
}

export interface ListWorkspacesOptions {
  repoSlug?: string;
  status?: WorkspaceStatus;
  /** true → archived only (History); false → non-archived (sidebar + Dashboard);
   *  undefined → all. Archived is identified by `archivedAt`, not `status`. */
  archived?: boolean;
}

/** Presence includes usable Git metadata. A returned folder with a dangling
 * .git pointer must stay on the recovery surface. Bounded synchronous metadata
 * reads keep workspace.list an aggregate rather than a Git process per row. */
function stampPresence(ws: Workspace): Workspace {
  let present = false;
  try {
    const dotGit = path.join(ws.path, ".git");
    const contents = readWorktreeGitMetadata(dotGit);
    let gitdir = dotGit;
    if (contents !== null) {
      const pointer = contents.match(/^gitdir:\s*(.+)$/);
      if (!pointer) return { ...ws, present: false };
      // Git may have finished before the project transaction. Keep the retry available.
      if (ws.placement !== "cloud" && ws.repoRoot && workspacePathIsAbsent(ws.repoRoot))
        return { ...ws, present: false };
      gitdir = path.resolve(ws.path, pointer[1]);
    }
    present = existsSync(path.join(gitdir, "HEAD"));
    let common = gitdir;
    if (present) {
      try {
        const relativeCommon = readWorktreeGitMetadata(
          path.join(gitdir, "commondir"),
        );
        if (relativeCommon === null) return { ...ws, present: false };
        common = path.resolve(gitdir, relativeCommon);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    present &&= existsSync(path.join(common, "objects"));
  } catch (error) {
    // Permission failures are surfaced by the operation that needs access.
    present = (error as NodeJS.ErrnoException).code === "EACCES";
  }
  return { ...ws, present };
}

export function listWorkspaces(opts: ListWorkspacesOptions = {}): Workspace[] {
  const hidden = listWorkspaceIdsWithMeta(REPO_READD_HIDDEN_META, "1");
  const removedRepos = listRemovedRepoRoots();
  const origins = localWorkspaceOrigins();
  return listWorkspacesFromDb(opts)
    .filter((workspace) => !removedRepos.has(workspace.repoRoot))
    .map(stampPresence)
    .map((workspace) => {
      const parent = origins.get(workspace.id)?.parentWorkspaceId;
      return parent ? { ...workspace, parentWorkspaceId: parent } : workspace;
    })
    .filter((workspace) => {
      if (!hidden.has(workspace.id)) return true;
      if (workspace.present === false) return false;
      // Once a folder returns it is an available workspace again. A later
      // deletion while the repo stays registered must retain its history.
      setWorkspaceMeta(workspace.id, REPO_READD_HIDDEN_META, "0");
      return true;
    });
}

// Durable visibility only: omitting an unrecoverable old owner on repo re-add
// must not erase its chats, identity, or any surviving recovery metadata.
export const REPO_READD_HIDDEN_META = "repository.readd-hidden.v1";

export async function reconcileReaddedRepoWorkspaces(
  repoRoot: string,
): Promise<void> {
  const root = await canonicalExistingPath(repoRoot);
  const rows = listWorkspacesFromDb();
  for (const row of rows) {
    if ((await canonicalExistingPath(row.repoRoot)) !== root) continue;
    const workspace = stampPresence(row);
    let recoverable = workspace.present !== false;
    if (!recoverable && hasManagedWorkspaceLocation(workspace) && !isAdoptedWorkspace(workspace.id)) {
      try {
        // A saved SHA/branch name is not enough: verify every object needed
        // to restore the snapshot. A stale worktree registration is likewise
        // not evidence that the original folder still exists.
        recoverable =
          (workspace.archivedAt != null || !existsSync(workspace.path)) &&
          !!workspace.archiveSnapshot &&
          await readableWorkspaceSnapshot(
            workspace.repoRoot,
            workspace.archiveSnapshot,
          );
        if (!recoverable && workspace.archivedAt == null) {
          const registrations = await listWorktreeRegistrations(
            workspace.repoRoot,
            { strict: true },
          );
          for (const [candidatePath, branch] of registrations) {
            if (branch !== workspace.branch || !existsSync(candidatePath)) continue;
            const owner = getWorkspaceByPath(candidatePath);
            if (owner && owner.id !== workspace.id) continue;
            // Locate accepts an original linked checkout, never the primary
            // repository or another workspace that now owns this branch.
            const pointer = readWorktreeGitMetadata(path.join(candidatePath, ".git"));
            if (!pointer?.startsWith("gitdir:")) continue;
            if (await managedCheckoutIdentityMatches({ ...workspace, path: candidatePath })) {
              recoverable = true;
              break;
            }
          }
        }
      } catch {
        // Unverifiable history stays private until another explicit re-add
        // can verify it, or its original folder returns. Nothing is deleted.
      }
    }
    const current = getWorkspaceById(row.id);
    if (
      !current ||
      current.repoRoot !== row.repoRoot ||
      current.branch !== row.branch ||
      current.path !== row.path ||
      current.archivedAt !== row.archivedAt ||
      current.archiveSnapshot !== row.archiveSnapshot ||
      getWorkspaceLifecycle(row.id)
    ) continue;
    setWorkspaceMeta(row.id, REPO_READD_HIDDEN_META, recoverable ? "0" : "1");
  }
}

export function getWorkspace(workspaceId: string): Workspace {
  const ws = getWorkspaceById(workspaceId);
  if (!ws) {
    throw new GitError({
      code: "WORKSPACE_NOT_FOUND",
      message: `Workspace ${workspaceId} not found`,
    });
  }
  return stampPresence(ws);
}

/** Manually set a workspace's lifecycle status (right-click → Set status). This
 *  is the ONLY path to "backlog"/"cancelled", and it deliberately BYPASSES
 *  advanceLifecycle's guards — the user is choosing explicitly (incl. reviving a
 *  cancelled workspace or moving a done one back to in-progress). Archive state
 *  is orthogonal and untouched. */
export function setWorkspaceStatus(
  workspaceId: string,
  status: WorkspaceStatus,
): void {
  getWorkspace(workspaceId); // throws WORKSPACE_NOT_FOUND if the row is gone
  updateWorkspace(workspaceId, { status });
}

/** Resolve an engine-owned synthetic Git target (currently `local-main`).
 * Synthetic rows deliberately do not live in the projects/workspaces tables,
 * so the workspace service supplies the one target it owns instead of seeding
 * a phantom project merely to make Git accept its id. Client-provided ids still
 * reach the normal workspace/known-repository clamps below. */
let syntheticGitWorkspaceResolver:
  | ((workspaceId: string) => Workspace | null)
  | null = null;

export function setSyntheticGitWorkspaceResolver(
  resolver: ((workspaceId: string) => Workspace | null) | null,
): void {
  syntheticGitWorkspaceResolver = resolver;
}

/** Synthesize a Workspace for a repo's primary checkout ("Local main" trunk) —
 *  no DB row exists for it. Used by `resolveRepoForGitOp` so git ops
 *  (status/diff/log + commit/push/stage/discard) can address the trunk by its
 *  repo root, exactly like a worktree. */
async function trunkWorkspace(repoRoot: string): Promise<Workspace> {
  let branch = "main";
  try {
    branch = await currentBranchName(repoRoot);
  } catch {
    /* detached HEAD → label it "main"; git ops still run against the path */
  }
  return {
    id: repoRoot,
    repoSlug: "",
    repoRoot,
    branch,
    // base-diff (`<base>...HEAD`) is a no-op for the trunk (HEAD is on the
    // branch); the meaningful trunk view is the working tree, via status().
    baseBranch: branch,
    path: repoRoot,
    status: "in-progress",
    createdAt: 0,
    archivedAt: null,
    stashRef: null,
    archivedHead: null,
    prNumber: null,
    prState: null,
    prUrl: null,
    agentId: null,
    lastActiveAt: null,
    present: true,
  };
}

/** Resolve a git-op target. A real worktree id → its DB row. A registered repo
 *  ROOT path (the "Local main" trunk, which has no row) → a synthesized trunk
 *  workspace running against the root itself. Gated by `isKnownRepoRoot` so a
 *  caller can only address repositories the owner has opened (mirrors the
 *  workspace.create clamp). Throws WORKSPACE_NOT_FOUND for an unknown id/path.
 *
 *  "Local main" is a FIRST-CLASS, EDITABLE workspace — the trunk is a full
 *  read+write git target, exactly like any worktree (status/diff/log AND
 *  commit/push/pull/stage/discard). It used to be read-only (writes threw
 *  TRUNK_READ_ONLY); that restriction was removed so main behaves like every
 *  other workspace. The `isKnownRepoRoot` gate stays — it's the security clamp
 *  (a caller can only reach repos the owner opened), NOT a read-only gate. */
export async function resolveRepoForGitOp(
  idOrRoot: string,
): Promise<Workspace> {
  try {
    return getWorkspace(idOrRoot);
  } catch (err) {
    const synthetic = syntheticGitWorkspaceResolver?.(idOrRoot) ?? null;
    if (synthetic?.id === idOrRoot) return stampPresence(synthetic);
    if (isKnownRepoRoot(idOrRoot)) {
      return trunkWorkspace(idOrRoot);
    }
    throw err;
  }
}

async function deletePublishedBranch(ws: Workspace, approvedHead: string): Promise<void> {
  const record = getWorkspaceMeta(ws.id, "published_branch");
  if (!record) return;
  const published = JSON.parse(record);
  if (published.branch !== ws.branch || published.remote !== resolveRepoGit(ws.repoRoot, ws).remote) return;
  const url = (await runGit(ws.repoRoot, ["remote", "get-url", "--push", "--all", published.remote])).stdout.trim();
  if (!url || url.includes("\n")) return;
  const { createHash } = await import("node:crypto");
  if (createHash("sha256").update(url).digest("hex") !== published.target || !await canDeletePublishedBranch(url, ws.branch)) return;
  const ref = `refs/heads/${ws.branch}`;
  await runGit(ws.repoRoot, ["push", "--no-follow-tags", `--force-with-lease=${ref}:${approvedHead}`, "--", url, `:${ref}`], { timeoutMs: 15_000 });
  setWorkspaceMeta(ws.id, "published_branch", "");
}

async function archiveBranchPolicy(ws: Workspace, opts: ArchiveOptions, inspection: ArchiveInspection): Promise<string | null> {
  const git = opSettingsResolve(ws.path, ws.repoRoot, ws).effective.git as Record<string, unknown>;
  const merged = opts.mergedPullRequest;
  if (!merged && git.delete_branch_on_archive !== true) return null;
  if (merged && (git.archive_on_merge !== true || ws.prNumber !== merged.number || ws.prState !== "merged")) {
    throw new GitError({ code: "VALIDATION_FAILED", message: "Automatic archive is no longer applicable." });
  }
  await assertManagedWorktreeOwnership(ws);
  const head = await revParseCommitOrNull(ws.path, "HEAD");
  if (merged && (!head || head !== merged.head || (merged.branch !== undefined && merged.branch !== ws.branch) ||
    (await runGit(ws.path, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"])).stdout)) {
    throw new GitError({ code: "VALIDATION_FAILED", message: "Workspace has unpublished or uncommitted changes." });
  }
  if (merged) await inspection.check(ws, opts);
  if (merged && opts.archiveInUse?.(ws.id, ws.path) !== false) {
    throw new GitError({ code: "VALIDATION_FAILED", message: "Workspace processes are still active.",
      context: { archiveInUse: true } });
  }
  if (opts.keepBranch || !head || ws.branch === ws.baseBranch || git.delete_branch_on_archive !== true || getWorkspaceMeta(ws.id, "owned_branch") !== ws.branch) return null;
  const unpublished = !merged && (await runGit(ws.path, ["rev-list", "-1", head, "--not", "--remotes"])).stdout.trim();
  if (unpublished && opts.confirmedUnpushedHead !== head) {
    throw new GitError({ code: "VALIDATION_FAILED", message: "This branch has unpushed commits.",
      context: { unpushedHead: head } });
  }
  return head;
}

// The renderer asks just before starting Archive. Consume that walk once, never its answer.
const archiveChecks = new Map<string, { path: string; at: number; inspection: ArchiveInspection }>();

export async function checkWorkspaceArchive(opts: ArchiveOptions, running?: ArchiveInspection) {
  const onQuestion = followArchiveQuestion(opts);
  if (!running) archiveChecks.delete(opts.workspaceId);
  const inspection = running ?? new ArchiveInspection();
  const ws = getWorkspace(opts.workspaceId);
  if (ws.archivedAt == null && !getWorkspaceLifecycle(ws.id) && existsSync(ws.path)) {
    // Every question comes before anything is stopped.
    if (!opts.mergedPullRequest) {
      // The preview only reads. Verify the Git registration on the archive flight
      // before stopping any process, even when we have just previewed the checkout.
      if (running) await assertManagedWorktreeOwnership(ws);
      else assertNoRegisteredNestedOwner(ws);
      await inspection.check(ws, opts, async hasEnv => {
        // The default only matches .env*. Avoid another Git walk of ignored build trees
        // on the path to Undo. The checkpoint still enumerates every configured match.
        const scan = hasEnv || [ws.path, ws.repoRoot].some(root => resolvePatternSource(root, ws.repoRoot).source !== "default");
        return [...(scan ? await workspaceFilesToCopy(ws) : []), ...readProvisionPaths(ws.id)];
      }).catch(onQuestion);
    }
    await archiveBranchPolicy(ws, opts, inspection);
    if (!running) {
      archiveChecks.set(ws.id, { path: ws.path, at: performance.now(), inspection });
      if (archiveChecks.size > 32) archiveChecks.delete(archiveChecks.keys().next().value!);
    }
  }
}

/** Archive a workspace. We capture the WHOLE working tree (committed +
 *  uncommitted + untracked-not-ignored), plus explicitly configured
 *  files-to-copy such as ignored `.env` files, into a durable per-workspace ref
 *  `refs/zeros/archive/<id>` via the per-turn snapshot plumbing, persist that
 *  snapshot's commit OID + the branch-tip anchor (`archived_head`) on the row,
 *  then remove the worktree folder. By default the branch ref is kept, and
 *  `restoreWorkspace` recreates the worktree and overlays the snapshot.
 *
 *  This replaces the old `git stash` path: the snapshot ref lives in the repo's
 *  shared object store (so it outlives the folder removal AND a later orphaned
 *  gitdir). Removal is verified before SQLite publishes the archive, so a
 *  blocked directory leaves a recoverable live row rather than a false success.
 *
 *  `repoRoot` is read off the workspace record (stored at create time),
 *  so callers don't need to re-supply it. */
export function archiveWorkspace(
  opts: ArchiveOptions,
  cleanup?: (mode: WorkspaceCleanupMode) => Promise<void>,
  beforeCheckoutEviction?: (
    workspaceId: string,
    worktreePath: string,
  ) => Promise<{ resume(): void; retire(): void }>,
  repoTaskBoundaryFactory?: RepoTaskBoundaryFactory,
): Promise<ArchiveResult> {
  return withWorkspaceLifecycleFlight(opts.workspaceId, "archive", async () => {
    const lifecycleStartedAt = Date.now();
    const reaperStartedAt = Date.now();
    const check = archiveChecks.get(opts.workspaceId);
    archiveChecks.delete(opts.workspaceId);
    const recent = check && !opts.mergedPullRequest && check.path === getWorkspace(opts.workspaceId).path &&
      performance.now() - check.at < 3_000 ? check.inspection : undefined;
    const inspection = new ArchiveInspection(undefined, recent);
    await checkWorkspaceArchive(opts, inspection);
    // New starts are fenced by the lifecycle flight. Automatic archive must never stop existing work.
    if (!opts.mergedPullRequest && !getWorkspaceLifecycle(opts.workspaceId)?.payload.mergedPullRequest) await cleanup?.("stop-processes");
    const reaperMs = Date.now() - reaperStartedAt;
    return archiveWorkspaceInner(
      opts,
      { lifecycleStartedAt, reaperMs, inspection },
      beforeCheckoutEviction,
      repoTaskBoundaryFactory,
      cleanup,
    );
  });
}

async function readManagedWorktreeRegistration(
  ws: Workspace,
): Promise<string | null | undefined> {
  let registrations: Map<string, string | null>;
  try {
    registrations = await listWorktreeRegistrations(ws.repoRoot, {
      strict: true,
    });
  } catch (cause) {
    throw new GitError({
      code: "GIT_COMMAND_FAILED",
      message: `Couldn't verify ownership of workspace directory ${ws.path}`,
      cause,
      remediation:
        "The workspace remains unchanged. Repair the repository's Git metadata, then retry.",
    });
  }
  return registrations.get(normalizePathForCompare(ws.path));
}

function resolveGitReportedPath(cwd: string, reported: string): string {
  return path.resolve(cwd, reported.trim());
}

async function canonicalExistingPath(candidate: string): Promise<string> {
  return normalizePathForCompare(
    await realpath(candidate).catch(() => path.resolve(candidate)),
  );
}

/** Return a separately registered semantic owner nested below this checkout.
 * Removing/moving the parent would cross that ownership boundary. Repository
 * roots and other workspace paths both count; stale registrations are still
 * protected until their owner is explicitly removed. */
function registeredNestedOwnerPath(ws: Workspace): string | null {
  const root = normalizePathForCompare(path.resolve(ws.path));
  const candidates = new Set<string>([
    ...listKnownRepoRoots(),
    ...listWorkspacesFromDb()
      .filter((workspace) => workspace.id !== ws.id)
      .map((workspace) => workspace.path),
  ]);
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = normalizePathForCompare(path.resolve(candidate));
    const relative = path.relative(root, resolved);
    if (
      relative !== "" &&
      relative !== ".." && !relative.startsWith(".." + path.sep) &&
      !path.isAbsolute(relative)
    ) {
      return candidate;
    }
  }
  return null;
}

function assertNoRegisteredNestedOwner(ws: Workspace): void {
  const nested = registeredNestedOwnerPath(ws);
  if (!nested) return;
  throw new GitError({
    code: "VALIDATION_FAILED",
    message: `Workspace contains a separately registered repository/workspace: ${nested}`,
    remediation:
      "Move or remove the nested project from Zeros before archiving, deleting, or relocating its parent workspace.",
    context: { workspaceId: ws.id, path: ws.path, nestedOwner: nested },
  });
}

type DetachedCheckout = { rebasingFrom: string } | { detached: true };

/** Verify both halves of linked-worktree ownership:
 *
 *  1. the parent repository still registers this exact path + branch; and
 *  2. the folder itself still resolves to that repository's common Git dir,
 *     top-level, and branch.
 *
 * Registration alone is insufficient: Finder/another tool can remove the
 * checkout without pruning `$GIT_COMMON_DIR/worktrees/*`, then place an
 * unrelated repository at the same human-readable path. */
async function managedCheckoutIdentityMatches(ws: Workspace, detached?: DetachedCheckout): Promise<boolean> {
  const rebasingFrom = detached && "rebasingFrom" in detached ? detached.rebasingFrom : undefined;
  const registeredBranch = await readManagedWorktreeRegistration(ws);
  if (registeredBranch !== (detached ? null : ws.branch)) return false;
  // Every linked checkout has its own `.git` indirection. Its absence proves
  // the registered path is stale without needing to run Git in a parent repo.
  if (!existsSync(path.join(ws.path, ".git"))) return false;

  try {
    const [top, worktreeCommon, repoCommon, branch] = await Promise.all([
      runGit(ws.path, ["rev-parse", "--show-toplevel"]),
      runGit(ws.path, ["rev-parse", "--git-common-dir"]),
      runGit(ws.repoRoot, ["rev-parse", "--git-common-dir"]),
      runGit(ws.path, ["branch", "--show-current"]),
    ]);
    const [actualTop, expectedTop, actualCommon, expectedCommon] =
      await Promise.all([
        canonicalExistingPath(top.stdout.trim()),
        canonicalExistingPath(ws.path),
        canonicalExistingPath(
          resolveGitReportedPath(ws.path, worktreeCommon.stdout),
        ),
        canonicalExistingPath(
          resolveGitReportedPath(ws.repoRoot, repoCommon.stdout),
        ),
      ]);
    return (
      actualTop === expectedTop &&
      actualCommon === expectedCommon &&
      branch.stdout.trim() === (detached ? "" : ws.branch) &&
      (!rebasingFrom || (await runGit(ws.path, ["rev-parse", "--verify", "refs/heads/" + ws.branch])).stdout.trim() === rebasingFrom)
    );
  } catch (cause) {
    throw new GitError({
      code: "GIT_COMMAND_FAILED",
      message: `Couldn't verify the Git identity of workspace directory ${ws.path}`,
      cause,
      remediation:
        "The folder was preserved. Repair its Git worktree metadata, then retry.",
      context: { workspaceId: ws.id, path: ws.path },
    });
  }
}

/** Does this row still own a present, Zeros-managed checkout? Used before the
 * service reaps processes so a stale row can never kill work in a replacement
 * folder. A failed Git read throws; `false` means ownership was disproved. */
export async function workspaceOwnsManagedCheckout(
  workspaceId: string,
  // After a switch, Git must prove the new branch before we can publish it to SQLite.
  switchedTo?: string | DetachedCheckout,
): Promise<boolean> {
  const ws = getWorkspace(workspaceId);
  if (
    isAdoptedWorkspace(ws.id) ||
    !hasManagedWorkspaceLocation(ws) ||
    !existsSync(ws.path)
  ) {
    return false;
  }
  // Abort the service-side process reaper before it can kill terminals/agents
  // owned by a more-specific nested project.
  assertNoRegisteredNestedOwner(ws);
  if (typeof switchedTo === "object") return managedCheckoutIdentityMatches(ws, switchedTo);
  return managedCheckoutIdentityMatches(switchedTo === undefined ? ws : { ...ws, branch: switchedTo });
}

/** Prove that a managed-looking path is still this row's registered checkout.
 * A row plus a path under the managed root is not sufficient ownership: the
 * original folder can be deleted and replaced by another repository between
 * renders. Destructive lifecycle work must fail closed in that case. */
async function assertManagedWorktreeOwnership(ws: Workspace): Promise<void> {
  assertNoRegisteredNestedOwner(ws);
  if (!(await managedCheckoutIdentityMatches(ws))) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `Workspace directory no longer has this workspace's exact Git identity: ${ws.path}`,
      remediation:
        "The folder was preserved. Refresh the workspace or repair its Git worktree registration before retrying.",
      context: {
        workspaceId: ws.id,
        path: ws.path,
        expectedBranch: ws.branch,
      },
    });
  }
}

/** Remove a managed checkout and verify the destructive half actually landed.
 * A journaled archive/delete is never committed while a replaced,
 * process-recreated, or permission-blocked directory is still present. */
async function removeManagedWorktreeForLifecycle(
  ws: Workspace,
  beforeCheckoutEviction?: (
    workspaceId: string,
    worktreePath: string,
  ) => Promise<{ resume(): void; retire(): void }>,
  finalCheck?: () => Promise<void>,
): Promise<PreparedDirectoryEviction> {
  await assertManagedWorktreeOwnership(ws);
  // Retire the exact recursive filesystem subscription before moving the
  // directory. A timer after the rename is not a synchronization primitive:
  // Chokidar/FSEvents can keep following the moved inode and then overwhelm
  // Bun when background cleanup recursively deletes a real, large checkout.
  const observation = await beforeCheckoutEviction?.(ws.id, ws.path);
  let staged: PreparedDirectoryEviction;
  try {
    // Remove ACLs that may remain from an older build before eviction.
    if (ws.kind === "design") {
      await unlockLegacyDesignWorkspaceLock(ws.path);
    } else {
      await unfenceDesignDirectory(ws.path);
    }
    await finalCheck?.();
    staged = await prepareWorktreeDirectoryEviction(ws.path);
  } catch (cause) {
    observation?.resume();
    if (isGitError(cause)) throw cause;
    throw new GitError({
      code: "GIT_COMMAND_FAILED",
      message: `Workspace directory could not be staged for removal: ${ws.path}`,
      cause,
      remediation:
        "Close processes using this folder and retry. The checkout and recovery journal were preserved.",
      context: { workspaceId: ws.id, path: ws.path },
    });
  }
  // Do not resume immediately after the rename: thousands of native callbacks
  // can already be queued for a busy checkout. Retiring keeps those exact old-
  // path events inert through background deletion. A restore at the same path
  // is recognized as a new target and gets a fresh watcher automatically.
  observation?.retire();
  console.log(`[worktree] staged ${ws.id} checkout for background removal`);
  try {
    // The original path is now absent, so Git only removes its small exact
    // administrative entry. It never recursively walks the checkout while the
    // engine is serving workspace requests.
    await removeMissingWorkspaceRegistration(ws);
  } catch (cause) {
    // Once the atomic rename lands, the durable lifecycle journal owns
    // roll-forward recovery. Do not restore an uncertain Git registration into
    // a live path; startup will retry exact registration cleanup, then reclaim
    // the owner-marked staged directory.
    console.warn(
      `[worktree] ${ws.id} checkout staged at ${staged.moved[0]}, but registration cleanup is pending`,
    );
    throw cause;
  }
  console.log(`[worktree] removed ${ws.id} checkout`);
  // The caller owns commit ordering. Recursive cleanup must not start until
  // the authoritative archive/delete DB transition has committed.
  return staged;
}

const requiredArchiveScriptLeftOut = (ws: Workspace) => new GitError({
  code: "VALIDATION_FAILED",
  message: "The required archive script can't run here, so this workspace was not archived.",
  context: { workspaceId: ws.id, requiredArchiveScript: true },
});

async function archiveWorkspaceInner(
  opts: ArchiveOptions,
  timing?: { lifecycleStartedAt: number; reaperMs: number; inspection: ArchiveInspection },
  beforeCheckoutEviction?: (
    workspaceId: string,
    worktreePath: string,
  ) => Promise<{ resume(): void; retire(): void }>,
  repoTaskBoundaryFactory?: RepoTaskBoundaryFactory,
  cleanup?: (mode: WorkspaceCleanupMode) => Promise<void>,
): Promise<ArchiveResult> {
  const archiveStartedAt = timing?.lifecycleStartedAt ?? Date.now();
  const reaperMs = timing?.reaperMs ?? 0;
  let checkpointMs = 0;
  let hookMs = 0;
  let removalMs = 0;
  let scanMs = 0;
  let designRecoveryMs = 0;
  let contextMs = 0;
  const snapshotTimings: SnapshotTimings = {
    seedMs: 0,
    stageMs: 0,
    forceAddMs: 0,
    writeMs: 0,
    reusedIndex: false,
  };
  const recordSnapshotTiming = (value: SnapshotTimings) => {
    snapshotTimings.seedMs += value.seedMs;
    snapshotTimings.stageMs += value.stageMs;
    snapshotTimings.forceAddMs += value.forceAddMs;
    snapshotTimings.writeMs += value.writeMs;
    snapshotTimings.reusedIndex ||= value.reusedIndex;
  };
  let stagedWorktree: PreparedDirectoryEviction | null = null;
  let ws = getWorkspace(opts.workspaceId);
  let journal = getWorkspaceLifecycle(opts.workspaceId);
  if (ws.archivedAt != null) {
    // A crash after the final row update but before an older build cleared its
    // intent is safe to settle idempotently.
    if (journal?.operation === "archive") {
      finishWorkspaceLifecycle(ws.id, {});
      journal = null;
    }
    return {
      archivedAt: ws.archivedAt,
      stashRef: ws.stashRef,
      archiveSnapshot: ws.archiveSnapshot ?? null,
      workspace: ws,
    };
  }
  if (journal && journal.operation !== "archive") {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `Workspace ${ws.id} has an interrupted ${journal.operation} operation`,
      remediation: "Restart Zeros to finish recovery, then retry.",
    });
  }
  // Refuse to archive an ADOPTED foreign worktree: archiving removes its folder,
  // which belongs to the external tool even when it happens to sit under the
  // managed root. Adopted worktrees are dropped via "remove from Zeros"
  // instead — the folder stays.
  if (isAdoptedWorkspace(ws.id) || !hasManagedWorkspaceLocation(ws)) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message:
        "This worktree was adopted from another tool, so its folder isn't owned by Zeros and can't be archived.",
      remediation: "Remove it from Zeros instead — the worktree stays on disk.",
    });
  }
  // A missing folder cannot produce a new checkpoint. Keep the owner and its
  // last saved snapshot so returning the folder or explicit recovery can heal it.
  if (!journal && !existsSync(ws.path)) {
    throw new GitError({
      code: "WORKTREE_MISSING",
      message:
        "This workspace's worktree folder is missing from disk, so it can't be archived.",
      remediation:
        "Restore the original folder to its saved path, or recover the latest saved snapshot. Chats and workspace history were kept.",
      context: { workspaceId: ws.id, path: ws.path },
    });
  }
  if (existsSync(ws.path)) {
    await assertManagedWorktreeOwnership(ws);
  }
  // Again, for what changed until everything was stopped. The automatic archive refuses them by itself.
  const inspection = timing?.inspection ?? new ArchiveInspection();
  const deleteBranchHead = !journal ? await archiveBranchPolicy(ws, opts, inspection) : null;
  // Capture the branch tip up-front as the restore recovery anchor. The branch
  // ref lives in the shared common gitdir, so this SHA stays valid after the
  // worktree folder is removed below — and lets `restoreWorkspace` recreate the
  // branch from the exact commit if it's later deleted out-of-band (stronger
  // than a legacy stash's first parent, which only exists when work was stashed).
  // Best-effort: a repo in a weird state must never block archiving.
  if (!journal) {
    const checkpointStartedAt = Date.now();
    let archivedHead: string | null = null;
    try {
      const { stdout } = await runGit(ws.repoRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${ws.branch}`,
      ]);
      archivedHead = stdout.trim() || null;
    } catch {
      /* restore falls back to origin/base/HEAD */
    }
    const scanStartedAt = Date.now();
    const filesToCopy = await workspaceFilesToCopy(ws);
    scanMs += Date.now() - scanStartedAt;
    const designStartedAt = Date.now();
    await recoverDesignStorageForArchive(ws.path);
    designRecoveryMs += Date.now() - designStartedAt;
    const contextStartedAt = Date.now();
    const archiveIncludePaths = [
      ...new Set([
        ...DESIGN_METADATA_PROTECTED_PATHS,
        ...registeredDesignDirectories(ws.path),
        ...filesToCopy,
        // Files given at create can be outside today's repo settings. Keep them
        // durable for the workspace's whole lifetime so archive never drops an
        // ignored provisioned file. A fork follows today's settings instead.
        ...readProvisionPaths(ws.id),
        // The context graph survives archive — a workspace's attachments and
        // shared docs are part of its durable record: force-add the owned
        // scopes, since `local/` is gitignored and `add -A` alone drops it.
        // Only when it holds real content, so an empty skeleton doesn't make
        // the missing-snapshot check below stricter for clean workspaces.
        ...(await contextGraphArchivePaths(ws.path)),
        // Disk-backed transcript images briefly lived under `.context/` before
        // the context graph landed. A transcript window lazily copies them into
        // the graph, but an unopened chat must survive archive until that read.
        ...(existsSync(path.join(ws.path, ".context/attachments"))
          ? LEGACY_ATTACHMENT_ARCHIVE_PATHS.filter((relative) =>
              existsSync(path.join(ws.path, relative)),
            )
          : []),
      ]),
    ];
    const omissions = opts.mergedPullRequest ? {} : await inspection
      .check(ws, opts, async () => archiveIncludePaths)
      .catch(followArchiveQuestion(opts));
    backupWorkspaceSettings(ws.id, ws.path);
    contextMs += Date.now() - contextStartedAt;
    const archiveSnapshot = await snapshotWorkingTree(
      ws.path,
      pendingArchiveSnapshotRef(ws.id),
      {
        largeFiles: "keep",
        ...(archivedHead ? { parent: archivedHead } : {}),
        forceAddPaths: archiveIncludePaths,
        ...omissions,
        keepContext: true,
        storedDrive: await driveFolders()?.open(ws.id, ws.path, { archive: true, removing: true }) || undefined,
        onTiming: recordSnapshotTiming,
        excludePaths: [
          path.relative(
            personalWorkspaceRoot(ws.path),
            workspaceSettingsPath(ws.path),
          ),
        ],
      },
    );
    // Snapshot capture is allowed to be absent for a genuinely clean tree
    // (committed work remains on the branch), but never remove a dirty tree
    // without a durable checkpoint.
    if (!archiveSnapshot) {
      let stdout: string;
      try {
        ({ stdout } = await runGit(ws.path, [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
        ]));
      } catch (err) {
        throw new GitError({
          code: "STASH_FAILED",
          message: `Couldn't verify a durable archive snapshot for ${ws.path}`,
          cause: err,
          remediation:
            "The workspace is unchanged and still live. Repair its Git worktree metadata, then retry.",
        });
      }
      // `git status` intentionally hides ignored files. Configured
      // files-to-copy/provisioned paths are part of the archive contract, so
      // their presence also makes a missing checkpoint fatal.
      const hasConfiguredIgnoredData = archiveIncludePaths.some((relative) =>
        existsSync(path.resolve(ws.path, relative)),
      );
      if (stdout.length > 0 || hasConfiguredIgnoredData || existsSync(path.join(ws.path, ".context/drive"))) {
        throw new GitError({
          code: "STASH_FAILED",
          message: `Couldn't capture the working tree for ${ws.path}`,
          remediation:
            "The workspace is unchanged and still live. Retry after checking Git status.",
        });
      }
    }
    journal = {
      workspaceId: ws.id,
      operation: "archive",
      phase: "prepared",
      sourcePath: ws.path,
      targetPath: null,
      sourceBranch: ws.branch,
      targetBranch: null,
      createFrom: null,
      archiveSnapshot,
      archivedHead,
      adaptations: [],
      payload: { archiveIncludePaths, ...(opts.confirmedSubmodules && { confirmedSubmodules: opts.confirmedSubmodules, confirmedLoss: opts.confirmedLoss }), ...(deleteBranchHead ? { deleteBranchHead } : {}),
        ...(opts.mergedPullRequest ? { mergedPullRequest: opts.mergedPullRequest } : {}) },
      includeBranch: false,
      startedAt: Date.now(),
    };
    // Keep the previous verified archive pinned until the new checkpoint has a
    // durable owner. A database failure retains both the live files and the
    // previous recovery point; the pending ref also protects the new capture.
    prepareArchive(opts, journal);
    ws = getWorkspace(ws.id);
    checkpointMs += Date.now() - checkpointStartedAt;
  }

  const confirmed = journal.payload.confirmedSubmodules;
  const previous = journal.payload.archiveHook as ReturnType<typeof resolveArchiveScript> | undefined;
  const answered = journal.payload.answeredArchiveCommandHash;
  let completed = typeof answered === "string" && !previous ? answered : undefined;
  if (previous?.command && journal.payload.archiveHookCompleted === true) completed = archiveHash(previous.command);
  const recheck = async (included?: string[]) => {
    try {
      return await inspection.check(ws, {
        ...opts, mergedPullRequest: journal?.payload.mergedPullRequest as ArchiveOptions["mergedPullRequest"],
        confirmedLoss: opts.confirmedLoss ?? journal?.payload.confirmedLoss as ArchiveOptions["confirmedLoss"],
        confirmedSubmodules: opts.confirmedSubmodules ??
          (Array.isArray(confirmed) ? confirmed.filter((name): name is string => typeof name === "string") : undefined),
      }, included && (async () => included), !!included);
    } catch (error) {
      abandonArchive(opts, error, completed);
      throw error;
    }
  };
  await publishArchiveSnapshot(ws, journal.archiveSnapshot);

  // Optional hooks retain their historical best-effort, at-most-once behavior.
  // Required cleanup is journaled before execution and retried until success.
  // Pin its command and deadline so settings edits cannot skip pending cleanup.
  let archiveHookStarted = false;
  let archiveScriptError: string | undefined;
  let archiveScriptSkipped = false;
  if (journal.phase === "prepared") {
    const hook = resolveArchiveScript(ws.path);
    archiveScriptSkipped = !!hook.command && opts.runScript === null;
    if (archiveScriptSkipped && hook.required) throw requiredArchiveScriptLeftOut(ws);
    if (completed && completed !== archiveHash(hook.command)) completed = undefined;
    if (!hook.command || archiveScriptSkipped || completed) {
      sealWorkspaceArchiveCheckpoint(ws.id, {
        archiveSnapshot: journal.archiveSnapshot,
        archivedHead: journal.archivedHead,
      });
      journal = { ...journal, phase: "archive-script-finished" };
      ws = getWorkspace(ws.id);
    } else {
      journal = { ...journal, phase: "archive-script-started",
        payload: { ...journal.payload, archiveHook: hook } };
      updateWorkspaceLifecycleDetails(ws.id, journal);
      archiveHookStarted = true;
    }
  }
  if (journal.phase === "archive-script-started" && journal.payload.archiveHook &&
      journal.payload.archiveHookCompleted !== true) {
    const hook = journal.payload.archiveHook as ReturnType<typeof resolveArchiveScript>;
    if (typeof hook.command !== "string" || !hook.command.trim() || typeof hook.required !== "boolean" ||
        !Number.isInteger(hook.timeoutMs) || hook.timeoutMs < 1000 || hook.timeoutMs > 3600_000) {
      throw new Error("The pending archive script receipt is invalid; the workspace was preserved");
    }
    if (hook.required && opts.runScript === null) throw requiredArchiveScriptLeftOut(ws);
    if (archiveHookStarted || hook.required) {
      const hookStartedAt = Date.now();
      try {
        if (opts.runScript) await opts.runScript({ command: hook.command, timeoutMs: hook.timeoutMs });
        else await runInlineScript({
          kind: "archive", command: hook.command, timeoutMs: hook.timeoutMs,
          workspaceId: ws.id, workspace: ws, worktreePath: ws.path, repoRoot: ws.repoRoot,
          baseBranch: ws.baseBranch ?? "", boundaryFactory: repoTaskBoundaryFactory,
        });
      } catch (err) {
        if (hook.required || (isGitError(err) && err.code === "CONTAINMENT_TEARDOWN_FAILED")) throw err;
        archiveScriptError = err instanceof Error ? err.message : String(err);
        console.warn(`[archive] archive script failed for ${ws.id} (continuing): ${archiveScriptError}`);
      } finally {
        hookMs += Date.now() - hookStartedAt;
      }
      completed = archiveHash(hook.command);
      journal = { ...journal, payload: { ...journal.payload, archiveHookCompleted: true } };
      updateWorkspaceLifecycleDetails(ws.id, journal);
    }
  }

  // The repo hook is allowed to mutate the worktree. Seal the exact post-hook
  // tree before removal, and repeat this step on restart when a crash happened
  // during/after the hook. This narrows the final snapshot→removal race and
  // prevents hook-created tracked/untracked files from being lost.
  if (journal.phase === "archive-script-started") {
    const checkpointStartedAt = Date.now();
    if (existsSync(ws.path)) {
      // A hook may edit files, but it must not silently switch this worktree to
      // another branch/repository. Preserve the pre-hook checkpoint and stop
      // before sealing an unrelated checkout under this workspace's ref.
      await assertManagedWorktreeOwnership(ws);
    }
    let finalHead = journal.archivedHead;
    try {
      const { stdout } = await runGit(ws.repoRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${ws.branch}`,
      ]);
      finalHead = stdout.trim() || finalHead;
    } catch {
      /* retain the pre-hook branch anchor */
    }
    const archiveIncludePaths = Array.isArray(
      journal.payload.archiveIncludePaths,
    )
      ? journal.payload.archiveIncludePaths.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : [];
    if (existsSync(ws.path)) {
      const designStartedAt = Date.now();
      await recoverDesignStorageForArchive(ws.path);
      designRecoveryMs += Date.now() - designStartedAt;
      archiveIncludePaths.push(
        ...DESIGN_METADATA_PROTECTED_PATHS,
        ...registeredDesignDirectories(ws.path),
      );
    }
    backupWorkspaceSettings(ws.id, ws.path);
    const sealedSnapshot = await snapshotWorkingTree(
      ws.path,
      pendingArchiveSnapshotRef(ws.id),
      {
        largeFiles: "keep",
        ...(finalHead ? { parent: finalHead } : {}),
        ...(existsSync(ws.path) && await recheck(archiveIncludePaths)),
        forceAddPaths: archiveIncludePaths,
        keepContext: true,
        storedDrive: await driveFolders()?.open(ws.id, ws.path, { archive: true, removing: true }) || undefined,
        onTiming: recordSnapshotTiming,
        excludePaths: [
          path.relative(
            personalWorkspaceRoot(ws.path),
            workspaceSettingsPath(ws.path),
          ),
        ],
      },
    );
    // A hook may deliberately remove its own checkout. The pre-hook snapshot
    // still losslessly protects the user's starting tree, so finish from it
    // when the directory is already gone. If the directory remains, fail
    // closed: a final checkpoint failure must not be followed by deletion.
    const folderMissing = !existsSync(ws.path);
    const finalSnapshot =
      sealedSnapshot ?? (folderMissing ? journal.archiveSnapshot : null);
    if (!finalSnapshot && !folderMissing) {
      throw new GitError({
        code: "STASH_FAILED",
        message: `Couldn't seal the final archive snapshot for ${ws.path}`,
        remediation:
          "The workspace remains live and its recovery journal is retained. Repair its Git worktree metadata, then retry.",
      });
    }
    sealWorkspaceArchiveCheckpoint(ws.id, {
      archiveSnapshot: finalSnapshot,
      archivedHead: finalHead,
    });
    await publishArchiveSnapshot(ws, finalSnapshot);
    journal = {
      ...journal,
      phase: "archive-script-finished",
      archiveSnapshot: finalSnapshot,
      archivedHead: finalHead,
    };
    ws = getWorkspace(ws.id);
    checkpointMs += Date.now() - checkpointStartedAt;
  }

  if (journal.phase !== "worktree-removed" || existsSync(ws.path)) {
    const removalStartedAt = Date.now();
    if (existsSync(ws.path)) {
      try {
        await archiveContext({
          ...contextOwner(ws),
          storedDrive: await driveFolders()?.open(ws.id, ws.path, { archive: true, removing: true }) || undefined,
          repository: ws.repoSlug,
          workspace: path.basename(ws.path),
        });
      } catch {
        // The sealed snapshot is the restore source; the visible copy cannot block Local archive.
        console.warn("[archive] context copy skipped reason=copy_failed");
      }
      const merged = journal.payload.mergedPullRequest as ArchiveOptions["mergedPullRequest"];
      const verify = async () => {
        if (!merged) { await recheck(); return; }
        try { await archiveBranchPolicy(getWorkspace(ws.id), { ...opts, mergedPullRequest: merged }, inspection); }
        catch (error) { clearWorkspaceLifecycle(ws.id); throw error; }
      };
      if (merged && cleanup) {
        await verify();
        try { await cleanup("idle-only"); }
        catch (error) { clearWorkspaceLifecycle(ws.id); throw error; }
      }
      stagedWorktree = await removeManagedWorktreeForLifecycle(ws, beforeCheckoutEviction, verify);
    } else {
      await removeMissingWorkspaceRegistration(ws);
    }
    updateWorkspaceLifecyclePhase(ws.id, "worktree-removed");
    removalMs += Date.now() - removalStartedAt;
  }
  const approvedHead = journal.payload.deleteBranchHead;
  if (typeof approvedHead === "string" && journal.archivedHead === approvedHead && journal.archiveSnapshot) {
    // A new commit, checkout or changed branch during the hook must survive the archive.
    try {
      const removed = await withWorktreeRegistryLock(ws.repoRoot, async () => {
        const registered = await listWorktreeRegistrations(ws.repoRoot, { strict: true });
        if ([...registered.values()].includes(ws.branch)) return false;
        await runGit(ws.repoRoot, ["update-ref", "--no-deref", "-d", `refs/heads/${ws.branch}`, approvedHead]);
        return true;
      });
      if (removed) await deletePublishedBranch(ws, approvedHead);
    } catch {
      console.warn(`[archive] could not complete branch cleanup for workspace ${ws.id}`);
    }
  }
  const archivedAt = Date.now();
  finishWorkspaceLifecycle(opts.workspaceId, {
    // Archive is ORTHOGONAL to lifecycle status: keep `status` intact so History
    // preserves it and restore brings the workspace back exactly as it was.
    // `archivedAt` is the archived flag (queried in listWorkspaces).
    archivedAt,
    stashRef: null,
    archivedHead: journal.archivedHead,
    archiveSnapshot: journal.archiveSnapshot,
  }, () => forgetArchiveScript(ws.id));
  stagedWorktree?.commit();
  await driveFolders()?.release(ws.id);
  // Cleanup follows the DB commit. A crash here leaves only a stale app-data
  // seed; seed recovery will not resurrect it because the row already exists.
  removeWorktreeSeed(ws.path);
  const archived = getWorkspace(opts.workspaceId);
  console.log(
    `[worktree] archived ${ws.id} in ${Date.now() - archiveStartedAt}ms ` +
      `(reap=${reaperMs}ms, checkpoint=${checkpointMs}ms, ` +
      `hook=${hookMs}ms, remove=${removalMs}ms)`,
  );
  console.log(
    `[worktree] archive checkpoint ${ws.id} ` +
      `(scan=${scanMs}ms, design=${designRecoveryMs}ms, context=${contextMs}ms, ` +
      `seed=${snapshotTimings.seedMs}ms, stage=${snapshotTimings.stageMs}ms, ` +
      `force-add=${snapshotTimings.forceAddMs}ms, write=${snapshotTimings.writeMs}ms, ` +
      `cached-index=${snapshotTimings.reusedIndex})`,
  );
  return {
    archivedAt,
    stashRef: null,
    archiveSnapshot: journal.archiveSnapshot,
    workspace: archived,
    ...(archiveScriptError !== undefined ? { archiveScriptError } : {}),
    ...(archiveScriptSkipped ? { archiveScriptSkipped: true as const } : {}),
  };
}

// ── Restore robustness helpers ("always unarchivable") ─────────────────────

/** The worktree paths git currently has registered for `repoRoot` (porcelain).
 *  Restore consults this so it never picks a target path that belongs to a LIVE
 *  worktree. Best-effort: returns [] if the listing fails.
 *
 *  Retried (see `readWorktreeListPorcelain`) because the empty fallback is the
 *  DANGEROUS direction here: this feeds `worktreePathOccupied()` and
 *  `firstFreeWorktreePath()`, so a transient read failure reads as "no path is
 *  occupied" and restore can target a path belonging to a LIVE worktree — a
 *  silent collision, strictly worse than the loud error the `strict: true`
 *  caller raises from the same race. */
async function listWorktreePaths(repoRoot: string): Promise<string[]> {
  try {
    const stdout = await readWorktreeListPorcelain(repoRoot);
    const paths: string[] = [];
    for (const line of stdout.split("\n")) {
      if (line.startsWith("worktree "))
        paths.push(line.slice("worktree ".length).trim());
    }
    return paths;
  } catch {
    return [];
  }
}

/** `git worktree list --porcelain` reads `.git/worktrees/<name>/` for every
 *  registration in the repo. A CONCURRENT `git worktree add` writes that admin
 *  directory in stages, so an overlapping read can hit a half-written entry and
 *  exit non-zero — a race inside Git itself, not in this code. Lifecycle
 *  operations on different workspaces legitimately overlap in one repo, so the
 *  window is reachable in normal use (and reliably in tests that drive
 *  create/archive through `Promise.all`).
 *
 *  `runGit` already retries transient `.git` LOCK contention, but no lock file
 *  is involved here, so `isGitLockContention` never matches and the blip
 *  reaches `strict: true` callers as a hard GitError.
 *
 *  Retrying is unconditionally safe: the command is read-only, so a failed
 *  attempt mutated nothing. The backoff is short because the admin directory is
 *  written in one burst — the window closes in milliseconds. Registry
 *  mutations are serialized per repository (worktree-registry.ts); reads stay
 *  outside that lock so they never wait behind another workspace's checkout. */
const WORKTREE_LIST_RETRY_BACKOFF_MS = [15, 50, 150];

async function readWorktreeListPorcelain(repoRoot: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await runGit(repoRoot, [
        "worktree",
        "list",
        "--porcelain",
      ]);
      return stdout;
    } catch (error) {
      if (attempt >= WORKTREE_LIST_RETRY_BACKOFF_MS.length) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, WORKTREE_LIST_RETRY_BACKOFF_MS[attempt]),
      );
    }
  }
}

/** Registered worktree path → checked-out branch. Used by restart recovery to
 * distinguish the worktree this restore already created from an unrelated
 * occupant that must never be removed. */
async function listWorktreeRegistrations(
  repoRoot: string,
  opts: { strict?: boolean } = {},
): Promise<Map<string, string | null>> {
  const registrations = new Map<string, string | null>();
  try {
    const stdout = await readWorktreeListPorcelain(repoRoot);
    let currentPath: string | null = null;
    for (const raw of `${stdout}\n`.split("\n")) {
      if (raw.startsWith("worktree ")) {
        currentPath = normalizePathForCompare(
          raw.slice("worktree ".length).trim(),
        );
        registrations.set(currentPath, null);
      } else if (currentPath && raw.startsWith("branch refs/heads/")) {
        registrations.set(
          currentPath,
          raw.slice("branch refs/heads/".length).trim(),
        );
      } else if (raw === "") {
        currentPath = null;
      }
    }
  } catch (error) {
    if (opts.strict) throw error;
    /* best effort; the subsequent git worktree add remains authoritative */
  }
  return registrations;
}

/** Remove only a missing workspace's exact Git registration.
 *
 * `git worktree prune` is repository-wide: deleting/restoring one workspace
 * would also erase stale registrations belonging to another dev instance or
 * external tool. `git worktree remove --force <exact path>` handles a missing
 * checkout and scopes cleanup to that path. A branch mismatch is preserved as
 * another owner's registration; read/remove/verify failures leave the DB
 * lifecycle journal intact so recovery can retry without guessing.
 */
async function removeMissingWorkspaceRegistration(
  ws: Pick<Workspace, "id" | "repoRoot" | "path" | "branch">,
): Promise<void> {
  if (existsSync(ws.path)) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `Refusing stale-registration cleanup while a folder exists at ${ws.path}`,
      remediation:
        "The folder and workspace record were preserved. Refresh and retry.",
      context: { workspaceId: ws.id, path: ws.path },
    });
  }
  const normalizedPath = normalizePathForCompare(ws.path);
  const registrations = await listWorktreeRegistrations(ws.repoRoot, {
    strict: true,
  });
  if (registrations.get(normalizedPath) !== ws.branch) return;

  try {
    // One --force removes an unlocked missing worktree registration. A locked
    // entry deliberately remains protected rather than escalating to -ff.
    await runWorktreeRegistryMutation(
      ws.repoRoot,
      ["worktree", "remove", "--force", ws.path],
      { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS },
    );
  } catch (cause) {
    const afterFailure = await listWorktreeRegistrations(ws.repoRoot, {
      strict: true,
    });
    if (afterFailure.get(normalizedPath) !== ws.branch) return;
    throw new GitError({
      code: "GIT_COMMAND_FAILED",
      message: `Couldn't remove the stale Git registration for workspace ${ws.id}`,
      cause,
      remediation:
        "The workspace record was preserved. Unlock or repair only this worktree registration, then retry.",
      context: { workspaceId: ws.id, path: ws.path },
    });
  }

  const remaining = await listWorktreeRegistrations(ws.repoRoot, {
    strict: true,
  });
  if (remaining.get(normalizedPath) === ws.branch) {
    throw new GitError({
      code: "GIT_COMMAND_FAILED",
      message: `Git kept the stale registration for workspace ${ws.id}`,
      remediation:
        "The workspace record was preserved. Repair only this worktree registration, then retry.",
      context: { workspaceId: ws.id, path: ws.path },
    });
  }
}

/** macOS reports some temp/home-adjacent paths through `/private/{var,tmp,etc}`
 *  while app state may store the shorter `/var` form. Normalize only for path
 *  equality checks; keep the original stored path for user-visible results. */
function normalizePathForCompare(p: string): string {
  // Git for Windows reports worktree registrations with forward slashes.
  if (process.platform === "win32") return p.replaceAll("/", path.sep);
  return p.replace(/^\/private(\/(?:var|tmp|etc)\/)/, "$1");
}

/** Can a path NOT host a fresh `git worktree add`? Any existing directory is
 *  occupied unless Git already proves it is this operation's worktree. Empty
 *  directories can still belong to another user/process and must never be
 *  populated, then removed, based on inference alone. */
async function worktreePathOccupied(
  p: string,
  registered: Set<string>,
  exceptWorkspaceId?: string,
): Promise<boolean> {
  if (registered.has(normalizePathForCompare(p))) return true;
  // Exact lookup includes create-journal rows that workspace.list deliberately
  // hides. Their path is still a durable reservation and must not be claimed by
  // a concurrent restore.
  const exactOwner = getWorkspaceByPath(p);
  if (exactOwner && exactOwner.id !== exceptWorkspaceId) return true;
  const normalized = normalizePathForCompare(path.resolve(p));
  if (
    listWorkspacesFromDb().some(
      (workspace) =>
        workspace.id !== exceptWorkspaceId &&
        normalizePathForCompare(path.resolve(workspace.path)) === normalized,
    )
  ) {
    return true;
  }
  return existsSync(p);
}

/** First free sibling path for a restored worktree: `<base>-2`, `-3`, … skipping
 *  anything on disk or registered as a worktree. Bounded so a pathological repo
 *  can't spin forever. */
async function firstFreeWorktreePath(
  basePath: string,
  registered: Set<string>,
  exceptWorkspaceId?: string,
): Promise<string> {
  for (let n = 2; n < 100; n++) {
    const candidate = `${basePath}-${n}`;
    if (
      !(await worktreePathOccupied(candidate, registered, exceptWorkspaceId))
    ) {
      return candidate;
    }
  }
  throw new GitError({
    code: "VALIDATION_FAILED",
    message: `restoreWorkspace: could not find a free path near ${basePath}`,
  });
}

/** Is `branch` currently checked out in ANY worktree of the repo (including the
 *  main checkout)? git refuses to check the same branch out twice, so restore
 *  forks a new branch when this is true. */
async function branchCheckedOutElsewhere(
  repoRoot: string,
  branch: string,
): Promise<boolean> {
  try {
    const stdout = await readWorktreeListPorcelain(repoRoot);
    const want = `branch refs/heads/${branch}`;
    return stdout.split("\n").some((l) => l.trim() === want);
  } catch {
    return false;
  }
}

/** First free branch name for a forked restore: `<branch>-restored`,
 *  `<branch>-restored-2`, … skipping any that already exist. */
async function firstFreeBranchName(
  repoRoot: string,
  branch: string,
): Promise<string> {
  const base = `${branch}-restored`;
  if (!getWorkspaceByBranch(repoRoot, base) && !(await refExists(repoRoot, `refs/heads/${base}`))) return base;
  for (let n = 2; n < 100; n++) {
    const candidate = `${base}-${n}`;
    if (!getWorkspaceByBranch(repoRoot, candidate) && !(await refExists(repoRoot, `refs/heads/${candidate}`)))
      return candidate;
  }
  throw new GitError({
    code: "VALIDATION_FAILED",
    message: `restoreWorkspace: could not find a free branch name near ${base}`,
  });
}

/** Resolve a commit-ish to a SHA, or null if it doesn't resolve to a commit.
 *  `^{commit}` peeling is literal under execFile (no shell), so a stash SHA or a
 *  `<sha>^1` parent both resolve safely. */
async function revParseCommitOrNull(
  cwd: string,
  ref: string,
  strict = false,
): Promise<string | null> {
  try {
    const { stdout } = await runGit(cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref}^{commit}`,
    ]);
    return stdout.trim() || null;
  } catch (error) {
    if (strict && !(isGitError(error) && error.context?.exitCode === 1 && !error.context.stderr))
      throw error;
    return null;
  }
}

// Journal marker for an orphan restore. This is not a valid Git ref.
const UNBORN_RESTORE_BASE = "HEAD^{unborn}";

/** Pick the best anchor to recreate a DELETED branch from, most-faithful first:
 *  the archive-time tip, the stash's first parent, origin/<branch>, the base
 *  branch, finally the repo HEAD or an orphan checkout if HEAD is unborn. */
async function resolveRestoreAnchor(
  ws: Workspace,
): Promise<{ ref: string; label: string }> {
  // 1. The exact commit the branch was on when archived (v16 anchor).
  if (ws.archivedHead) {
    const sha = await revParseCommitOrNull(ws.repoRoot, ws.archivedHead);
    if (sha) return { ref: sha, label: "its last saved commit" };
  }
  // 2. The stash's first parent == the branch tip at stash time.
  if (ws.stashRef) {
    const sha = await revParseCommitOrNull(ws.repoRoot, `${ws.stashRef}^1`);
    if (sha) return { ref: sha, label: "its last saved commit" };
  }
  // 3. The remote-tracking branch, if it still exists.
  const pushTarget = await workspacePushTarget(ws.repoRoot, ws.branch).catch(() => null);
  const remote = pushTarget?.remote ?? resolveRepoGit(ws.repoRoot, ws).remote;
  const remoteBranch = pushTarget?.branch ?? ws.branch;
  if (await refExists(ws.repoRoot, `refs/remotes/${remote}/${remoteBranch}`)) {
    return { ref: `${remote}/${remoteBranch}`, label: `${remote}/${remoteBranch}` };
  }
  // 4. The base branch.
  if (
    ws.baseBranch &&
    (await refExists(ws.repoRoot, `refs/heads/${ws.baseBranch}`))
  ) {
    return { ref: ws.baseBranch, label: `the base branch "${ws.baseBranch}"` };
  }
  // Older archives can lack a branch tip even when the repo has commits.
  if (!(await revParseCommitOrNull(ws.repoRoot, "HEAD", true))) {
    const { stdout } = await runGit(ws.repoRoot, ["symbolic-ref", "--quiet", "HEAD"], { readOnly: true });
    const headRef = stdout.trim();
    if (headRef.startsWith("refs/heads/") && !(await refExists(ws.repoRoot, headRef))) {
      return { ref: UNBORN_RESTORE_BASE, label: "an empty checkout" };
    }
  }
  return { ref: "HEAD", label: "the repository's current state" };
}

/** Best-effort recovery net for an archive that captured NO durable snapshot
 *  (e.g. the worktree was already orphaned at archive time, so
 *  snapshotWorkingTree returned null). Re-applies the most recent per-turn POST
 *  snapshot for the workspace that still resolves to a commit. Returns true when
 *  something was overlaid. Turn snapshots are pruned at the retention cap, so
 *  this is a safety net, not a guarantee — committed work is already back via
 *  the branch checkout regardless. */
async function recoverFromLatestTurnSnapshot(
  ws: Workspace,
  targetPath: string,
): Promise<boolean> {
  try {
    for (const turn of listTurnsForWorkspace(ws.id)) {
      const snap = turn.postSnapshot ?? turn.preSnapshot;
      if (!snap) continue;
      if (!(await revParseCommitOrNull(ws.repoRoot, snap))) continue;
      return await restoreWorktreeFromSnapshot(targetPath, snap);
    }
  } catch {
    /* best effort — committed work is already restored via the branch */
  }
  return false;
}

const CONTEXT_ROOT = "archive.context-root.v1";
const contextOwner = (ws: Workspace) => ({
  sourceRoot: ws.path,
  channelRoot: path.dirname(worktreesRoot()),
  identity: JSON.stringify(["local", ws.organizationId ?? null, ws.canonicalId ?? ws.id,
    getWorkspaceMeta(ws.id, CONTEXT_ROOT) ?? ws.repoRoot]),
});

/** For a host: nobody there can open the visible copy from an app. */
export async function restoreWorkspaceContext(workspaceId: string): Promise<void> {
  await bringContextBack(contextOwner(getWorkspace(workspaceId)));
}

/** Restore an archived workspace, adapting to the world as it is now. Recreates
 *  the worktree and reapplies its durable checkpoint (or a legacy stash),
 *  ADAPTING rather than failing
 *  when the world changed while archived:
 *    • original folder reoccupied  → restore to a fresh sibling path
 *    • branch checked out elsewhere → fork a new branch off it
 *    • branch deleted out-of-band   → recreate it from the saved commit anchor
 *  Checkpoint/stash conflicts are returned as a list (not thrown) — the
 *  worktree remains usable, with conflict markers in the listed files. `adaptations`
 *  describes anything that had to change so the caller can tell the user. */
export function restoreWorkspace(workspaceId: string): Promise<RestoreResult> {
  return withWorkspaceLifecycleFlight(workspaceId, "restore", async () => {
    const startedAt = Date.now();
    const timings: RestoreTimings = {};
    const result = await makingCheckout(() => restoreWorkspaceInner(workspaceId, false, timings));
    console.log(
      `[worktree] restored ${workspaceId} in ${Date.now() - startedAt}ms ` +
        `(check=${timings.check ?? 0}ms, add=${timings.add ?? 0}ms, ` +
        `apply=${timings.apply ?? 0}ms, finish=${timings.finish ?? 0}ms, ` +
        `conflicts=${result.conflicts.length}, adaptations=${result.adaptations.length})`,
    );
    return result;
  });
}

/** Check the saved tree's complete object closure before promising or creating
 * a replacement checkout. Traversing the tree does not walk repository history. */
async function readableWorkspaceSnapshot(
  repoRoot: string,
  snapshot: string,
  strict = false,
): Promise<boolean> {
  try {
    if (!(await revParseCommitOrNull(repoRoot, snapshot, strict))) return false;
    const objects = await runGit(repoRoot, [
      "rev-list",
      "--objects",
      "--missing=print",
      `${snapshot}^{tree}`,
    ]);
    return !objects.stdout.split("\n").some((line) => line.startsWith("?"));
  } catch (error) {
    if (strict) throw error;
    return false;
  }
}

export function workspacePathIsAbsent(folder: string): boolean {
  try {
    lstatSync(folder);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return true;
    throw error;
  }
}

/** Inspect only on recovery intent, never one Git subprocess per list row. */
export async function getWorkspaceRecoveryInfo(workspaceId: string): Promise<{
  action: "restore" | "locate" | "repository" | "none";
  disk?: string;
  snapshotAt: number | null;
  deletable: boolean;
}> {
  const ws = getWorkspace(workspaceId);
  const adopted = isAdoptedWorkspace(ws.id);
  const managed = hasManagedWorkspaceLocation(ws);
  const none = {
    action: "none" as const,
    snapshotAt: null,
    deletable: (adopted || managed) && ws.placement !== "cloud" &&
      ws.archivedAt == null && !getWorkspaceLifecycle(ws.id) && workspacePathIsAbsent(ws.path),
  };
  if (ws.placement === "cloud" || !ws.repoRoot) return none;
  if (workspacePathIsAbsent(ws.repoRoot)) {
    if (ws.archivedAt != null || workspacePathIsAbsent(ws.path) ||
        workspacePathIsAbsent(path.join(ws.path, ".git"))) return none;
    const disk = ws.repoRoot.match(/^\/Volumes\/([^/]+)\//)?.[1];
    return { ...none, action: "repository",
      ...(disk && workspacePathIsAbsent(path.join("/Volumes", disk)) ? { disk } : {}) };
  }
  if (ws.archivedAt == null && missingLinkedRoot(ws)) return { ...none, action: "repository" };
  if (adopted || !managed) return none;
  const hasFolder = !workspacePathIsAbsent(ws.path);
  let snapshotError: unknown;
  try {
    if (
      !hasFolder &&
      ws.archiveSnapshot &&
      (await readableWorkspaceSnapshot(ws.repoRoot, ws.archiveSnapshot, true))
    ) {
      const date = await runGit(ws.repoRoot, [
        "show",
        "-s",
        "--format=%ct",
        ws.archiveSnapshot,
      ]);
      return {
        action: "restore",
        snapshotAt: Number(date.stdout.trim()) * 1000 || null,
        deletable: false,
      };
    }
  } catch (error) {
    snapshotError = error;
  }
  const registrations = await listWorktreeRegistrations(ws.repoRoot, { strict: true });
  if ([...registrations.values()].includes(ws.branch) ||
    (hasFolder && await revParseCommitOrNull(ws.repoRoot, `refs/heads/${ws.branch}`, true))) {
    return { action: "locate", snapshotAt: null, deletable: false };
  }
  // A failed probe allows another confirmed recovery path, but never "none".
  if (snapshotError !== undefined) throw snapshotError;
  return none;
}

/** A linked checkout may have been on another disk when its siblings moved.
 * Its saved project now points at the destination, but Git still names the
 * missing original. Only the destination's backlink can confirm this. */
function missingLinkedRoot(ws: Workspace): string | null {
  if (ws.present !== false || workspacePathIsAbsent(ws.path)) return null;
  const file = path.join(ws.path, ".git");
  if (workspacePathIsAbsent(file)) return null;
  const pointer = readWorktreeGitMetadata(file)?.match(/^gitdir: (.+)$/)?.[1];
  if (!pointer || !path.isAbsolute(pointer)) return null;
  const root = path.resolve(pointer, "../../..");
  return pointer === path.join(root, ".git", "worktrees", path.basename(pointer)) &&
    workspacePathIsAbsent(root) ? root : null;
}

type PointerChange = { file: string; before: string; admin: string; back: string };

/** Walk the chosen registry, not arbitrary Git paths supplied by a checkout.
 * Every present workspace must match exactly once before we write anything. */
async function movedPointers(common: string, old: string, present: Workspace[], returning: boolean) {
  const registry = path.join(common, "worktrees");
  const required = new Set<string>();
  for (const ws of present) required.add(path.join(await realpath(ws.path), ".git"));
  if (required.size !== present.length || await realpath(registry) !== registry) return null;
  const matched = new Set<string>();
  const changes: PointerChange[] = [];
  for (const entry of await readdir(registry, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const admin = path.join(registry, entry.name);
    const backlink = path.join(admin, "gitdir");
    if (workspacePathIsAbsent(backlink)) continue;
    const back = readWorktreeGitMetadata(backlink);
    if (!back) continue;
    const file = path.resolve(admin, back);
    const owned = required.has(file);
    if (path.basename(file) !== ".git" || (!owned && returning) || workspacePathIsAbsent(file)) continue;
    if (await realpath(file) !== file) continue;
    const before = readWorktreeGitMetadata(file);
    if (before === null) continue;
    const original = path.join(old, ".git", "worktrees", entry.name);
    const link = before.match(/^gitdir: (.+)$/)?.[1];
    const pointer = link && path.resolve(path.dirname(file), link);
    const stale = pointer && normalizePathForCompare(pointer) === normalizePathForCompare(original);
    // External worktrees need an intact old link. Only a saved workspace with
    // an exact backlink can recover from a torn write by a previous version.
    if (!owned && !stale) continue;
    if (!stale && pointer !== admin) {
      if (pointer && !workspacePathIsAbsent(path.join(pointer, "HEAD"))) return null;
      if (!`gitdir: ${original}`.startsWith(before) && !`gitdir: ${admin}`.startsWith(before)) return null;
    }
    const parent = readWorktreeGitMetadata(path.join(admin, "commondir"));
    if (!parent || path.resolve(admin, parent) !== common || matched.has(file)) return null;
    const head = readWorktreeGitMetadata(path.join(admin, "HEAD"));
    const branch = head?.match(/^ref: (refs\/heads\/[^\s~^:?*[\\]+)$/)?.[1];
    const ref = branch ?? head?.match(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)?.[0];
    if (!ref) return null;
    const opts = { readOnly: true, timeoutMs: 5000, env: { GIT_NO_LAZY_FETCH: "1" } };
    try {
      await runGit(path.dirname(common), ["rev-parse", "--verify", `${ref}^{commit}`], opts);
    } catch {
      // An unborn branch has a symbolic HEAD but no commit to verify.
      if (!branch || (await runGit(path.dirname(common), ["rev-list", "--all", "-1"], opts)).stdout.trim()) return null;
    }
    matched.add(file);
    if (pointer !== admin) changes.push({ file, before, admin, back });
  }
  return [...required].every(file => matched.has(file)) ? changes : null;
}

async function replaceMovedPointer({ file, before, admin, back }: PointerChange) {
  const temp = `${file}.${randomUUID()}.tmp`;
  await writeGitTemporaryFile(temp, `gitdir: ${admin}\n`);
  try {
    if (realpathSync.native(file) !== file || realpathSync.native(admin) !== admin ||
        readWorktreeGitMetadata(file) !== before || readWorktreeGitMetadata(path.join(admin, "gitdir")) !== back)
      throw new Error("Worktree changed during repair");
    renameSync(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

function publishMovedRepository(oldRoot: string, root: string, rows: Workspace[]) {
  return withSettingsTransaction(tx => {
    tx.moveRepository(oldRoot, root);
    const project = moveRepoRoot(oldRoot, root, rows[0].repoSlug);
    const update = openZerosDb().prepare("UPDATE workspaces SET repo_root = ?, repo_slug = ? WHERE id = ? AND repo_root = ?");
    for (const ws of rows) {
      // Only the live checkout needs the project's slug. An archive can
      // retain a separate reservation until it is restored on a free branch.
      let slug = project.repoSlug || ws.repoSlug;
      const owner = getWorkspaceByBranch(root, ws.branch, ws.id);
      if (owner && owner.repoSlug === slug) {
        if (ws.archivedAt != null) slug = freeRepoSlug(slug);
        else if (owner.archivedAt != null)
          openZerosDb().prepare("UPDATE workspaces SET repo_slug = ? WHERE id = ?").run(freeRepoSlug(slug), owner.id);
      }
      if (writeWorkspaceBranch(ws.branch, () => update.run(root, slug, ws.id, ws.repoRoot)).changes !== 1)
        throw new Error("Workspace changed during repository repair");
      // Keep the first archive key across moves, in the same commit as the row.
      // The optional copy must never hold up checkout recovery.
      try {
        if (!getWorkspaceMeta(ws.id, CONTEXT_ROOT)) setWorkspaceMeta(ws.id, CONTEXT_ROOT, ws.repoRoot);
      } catch {
        console.warn("[archive] could not retain the context lookup key");
      }
    }
    const nested = listKnownRepoRoots().filter(p => p.startsWith(oldRoot + path.sep));
    rebindChatsFolder(oldRoot, root, undefined, folder =>
      !nested.some(p => folder === p || folder.startsWith(p + path.sep)));
    return project;
  });
}

type RepairTransition = <T>(rows: Workspace[], repair: () => Promise<T>) => Promise<T>;

export function reconnectRepository(
  workspaceId: string, selected: string, working: (id: string) => boolean,
  transition: RepairTransition = (_rows, repair) => repair(),
) {
  return withWorkspaceLifecycleFlight(workspaceId, "restore", () =>
    reconnectRepositoryInner(workspaceId, selected, working, transition), `reconnect:${workspaceId}:${selected}`);
}

async function reconnectRepositoryInner(
  workspaceId: string, selected: string, working: (id: string) => boolean, transition: RepairTransition,
) {
  const source = getWorkspace(workspaceId);
  const different = { status: "different" } as const;
  if (source.placement === "cloud" || source.archivedAt != null || !path.isAbsolute(source.repoRoot) ||
      workspacePathIsAbsent(source.path) || !path.isAbsolute(selected)) return different;
  const returning = !workspacePathIsAbsent(source.repoRoot);
  const old = returning ? missingLinkedRoot(source) : source.repoRoot;
  if (!old) return different;
  const root = await realpath(selected);
  if (returning && root !== await realpath(source.repoRoot)) return different;
  const all = listWorkspacesFromDb().filter(ws => ws.placement !== "cloud");
  const oldKey = normalizePathForCompare(path.resolve(old));
  const newKey = normalizePathForCompare(root);
  const key = (folder: string) => normalizePathForCompare(path.resolve(folder));
  const involved = (folder: string) => key(folder) === oldKey || key(folder) === newKey;
  const rows = returning ? [source] : all.filter(ws => key(ws.repoRoot) === oldKey);
  const siblings = rows.filter(ws => ws.id !== workspaceId);
  if (!rows.some(ws => ws.id === workspaceId)) return different;
  const checkIdle = () => {
    const pending = listWorkspaceLifecycles().some(entry => {
      const ws = getWorkspaceById(entry.workspaceId);
      return ws && ws.placement !== "cloud" && involved(ws.repoRoot);
    });
    if (pending || [...creatingWorkspaces.values()].some(involved))
      throw new Error("Workspace lifecycle operation in progress");
    const busy = rows.find(ws => working(ws.id));
    return busy && { status: "working" as const, workspace: busy };
  };
  const busy = checkIdle();
  if (busy) return busy;
  let verified = false;
  const repair = async () => withWorktreeRegistryLock(root, async common => {
    if (common !== path.join(root, ".git") || workspacePathIsAbsent(source.path)) return different;
    const present = rows.filter(ws => !workspacePathIsAbsent(ws.path));
    const changes = await movedPointers(common, old, present, returning);
    if (!changes) return different;
    const active = checkIdle();
    if (active) return active;
    if (!workspacePathIsAbsent(old)) return different;
    verified = true;
    repairingRepositories.add(newKey);
    // Git may have switched branches externally. Check the saved claims
    // before changing any pointer, including those of sibling worktrees.
    if (!returning) {
      const slug = projectForRoot(root)?.repoSlug;
      for (const ws of rows) {
        if (ws.archivedAt != null) continue;
        const owner = getWorkspaceByBranch(root, ws.branch, ws.id);
        if (owner && owner.archivedAt == null) throw branchConflict(ws.branch);
        if (slug && owner?.repoSlug !== slug) checkBranchReservation(slug, ws.branch, ws.id);
      }
    }
    for (const pointer of changes) await replaceMovedPointer(pointer);
    const project = returning ? projectForRoot(root)! : publishMovedRepository(old, root, rows);
    for (const ws of rows) refreshWorktreeSeed(ws.id);
    return {
      status: "repaired" as const, project, workspaces: rows.map(ws => getWorkspace(ws.id)),
      count: present.filter(ws => ws.archivedAt == null).length,
    };
  }, { timeoutMs: 5000 }).catch(error => {
    if (!verified && (isGitError(error) || (error as NodeJS.ErrnoException).code === "ENOENT")) return different;
    throw error;
  }).finally(() => {
    if (verified) repairingRepositories.delete(newKey);
  });
  // The same lifecycle admission that protects restore also fences new agent
  // starts. Acquire all rows synchronously before the first Git read.
  const acquire = (i: number): ReturnType<typeof repair> => i === siblings.length
    ? transition(rows, repair)
    : withWorkspaceLifecycleFlight(siblings[i].id, "restore", () => acquire(i + 1), `reconnect:${workspaceId}:${selected}`);
  return acquire(0);
}

/** Reconnect the original linked checkout in place. No working file is copied,
 * reset, or moved. Git repair is replayable if the process stops before the
 * atomic workspace/chat rebind commits. */
export async function locateWorkspaceFolder(
  workspaceId: string,
  selectedPath: string,
): Promise<RestoreResult> {
  if (!path.isAbsolute(selectedPath))
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "Select the original workspace folder using Locate.",
    });
  const initial = getWorkspace(workspaceId);
  if (
    normalizePathForCompare(path.resolve(selectedPath)) ===
    normalizePathForCompare(initial.path)
  ) {
    return recoverMissingWorkspace(workspaceId);
  }
  return withWorkspaceLifecycleFlight(
    workspaceId,
    "restore",
    async () => {
      const ws = getWorkspace(workspaceId);
      const reject = () =>
        new GitError({
          code: "VALIDATION_FAILED",
          message:
            "Select the original workspace folder. The selected folder was not changed.",
        });
      if (
        ws.archivedAt != null ||
        existsSync(ws.path) ||
        isAdoptedWorkspace(ws.id) ||
        !hasManagedWorkspaceLocation(ws) ||
        getWorkspaceLifecycle(ws.id) ||
        !path.isAbsolute(selectedPath)
      )
        throw reject();
      const targetPath = await realpath(selectedPath);
      const owner = getWorkspaceByPath(targetPath);
      if (owner && owner.id !== ws.id) throw reject();
      const target = { ...ws, path: targetPath };
      assertNoRegisteredNestedOwner(target);
      if (!(await lstat(targetPath)).isDirectory()) throw reject();
      let pointer: string | null;
      try {
        pointer = readWorktreeGitMetadata(path.join(targetPath, ".git"));
      } catch {
        throw reject();
      }
      const match = pointer?.match(/^gitdir:\s*(.+)$/);
      if (!match) throw reject();
      const common = await realpath(
        (
          await runGit(ws.repoRoot, [
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
          ])
        ).stdout.trim(),
      );
      const gitdir = await realpath(path.resolve(targetPath, match[1])).catch(
        () => "",
      );
      if (path.dirname(gitdir) !== path.join(common, "worktrees"))
        throw reject();
      const head = readWorktreeGitMetadata(path.join(gitdir, "HEAD"));
      const backPointer = readWorktreeGitMetadata(path.join(gitdir, "gitdir"));
      if (
        head !== `ref: refs/heads/${ws.branch}` ||
        !backPointer ||
        ![ws.path, targetPath].some(
          (folder) =>
            normalizePathForCompare(path.resolve(path.dirname(backPointer))) ===
            normalizePathForCompare(folder),
        )
      )
        throw reject();
      await runWorktreeRegistryMutation(ws.repoRoot, [
        "worktree",
        "repair",
        targetPath,
      ]);
      if (!(await managedCheckoutIdentityMatches(target))) throw reject();
      const restoredAt = Date.now();
      finishWorkspaceLifecycle(
        ws.id,
        { path: targetPath, lastActiveAt: restoredAt },
        () => {
          setWorkspaceMeta(ws.id, LOCATED_WORKSPACE_PATH, targetPath);
          rebindChatsFolder(ws.path, targetPath, ws.id);
        },
      );
      await driveFolders()?.release(ws.id);
      await driveFolders()?.open(ws.id, targetPath, { restore: true });
      removeWorktreeSeed(ws.path);
      const workspace = getWorkspace(ws.id);
      writeWorktreeSeed(workspace);
      return {
        workspace,
        restoredAt,
        path: targetPath,
        branch: ws.branch,
        conflicts: [],
        adaptations: [],
      };
    },
    "locate",
  );
}

/** Recover a live workspace without deleting its durable owner. Returned files
 * are authoritative: rebuild only missing Git metadata and never overlay a
 * snapshot on them. A still-missing checkout requires a verified saved snapshot. */
export function recoverMissingWorkspace(
  workspaceId: string,
): Promise<RestoreResult> {
  return withWorkspaceLifecycleFlight(
    workspaceId,
    "restore",
    async () => {
      const ws = getWorkspace(workspaceId);
      if (
        ws.archivedAt != null ||
        isAdoptedWorkspace(ws.id) ||
        !hasManagedWorkspaceLocation(ws)
      ) {
        throw new GitError({
          code: "VALIDATION_FAILED",
          message: "Only a missing Zeros workspace can be recovered here.",
        });
      }
      if (!existsSync(ws.path)) {
        if (!ws.archiveSnapshot)
          throw new GitError({
            code: "WORKTREE_MISSING",
            message:
              "No saved snapshot is available. Restore the original folder from Trash or a backup. Your chats and workspace record were kept.",
          });
        return makingCheckout(() => restoreWorkspaceInner(workspaceId, true));
      }
      if (getWorkspaceLifecycle(ws.id))
        throw new GitError({
          code: "VALIDATION_FAILED",
          message:
            "Finish the interrupted workspace operation before repairing this folder.",
        });
      const adaptations: string[] = [];
      if (!(await managedCheckoutIdentityMatches(ws))) {
        if (!(await lstat(ws.path)).isDirectory())
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: "The saved path is not the original workspace folder.",
          });
        const dotGit = path.join(ws.path, ".git");
        let pointerContents: string | null;
        try {
          pointerContents = readWorktreeGitMetadata(dotGit);
        } catch {
          pointerContents = null;
        }
        if (pointerContents === null)
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: "The returned folder has no recoverable Git pointer.",
          });
        const pointer = pointerContents.match(/^gitdir:\s*(.+)$/);
        const common = await realpath(
          (
            await runGit(ws.repoRoot, [
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            ])
          ).stdout.trim(),
        );
        const gitdir = pointer ? path.resolve(ws.path, pointer[1]) : "";
        const registrationRoot = path.join(common, "worktrees");
        let parent = gitdir
          ? await realpath(path.dirname(gitdir)).catch(() => "")
          : "";
        // Git removes worktrees/ itself when pruning its last registration.
        // Resolve its surviving common-directory parent before recreating it.
        if (
          !parent &&
          gitdir &&
          path.basename(path.dirname(gitdir)) === "worktrees"
        ) {
          const parentCommon = await realpath(
            path.dirname(path.dirname(gitdir)),
          ).catch(() => "");
          if (parentCommon === common) parent = registrationRoot;
        }
        if (parent !== registrationRoot || existsSync(gitdir)) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message:
              "The returned folder's Git metadata does not match a missing registration in this repository. Its files were preserved.",
          });
        }
        if (await branchCheckedOutElsewhere(ws.repoRoot, ws.branch))
          throw new GitError({
            code: "VALIDATION_FAILED",
            message:
              "This branch is in use by another worktree. Its files were preserved.",
          });
        const head = await revParseCommitOrNull(
          ws.repoRoot,
          `refs/heads/${ws.branch}`,
        );
        if (!head)
          throw new GitError({
            code: "VALIDATION_FAILED",
            message:
              "The original branch is missing. Restore that branch before reconnecting this folder.",
          });
        // Build the admin entry outside worktrees/ and publish it atomically.
        // read-tree reconstructs the index only: deleted, untracked and ignored
        // working files remain byte-for-byte untouched, unlike a file overlay.
        const prepared = await mkdtemp(path.join(common, "zeros-recovery-"));
        try {
          await writeGitTemporaryFile(path.join(prepared, "commondir"), `${common}\n`);
          await writeGitTemporaryFile(path.join(prepared, "gitdir"), `${dotGit}\n`);
          await writeGitTemporaryFile(
            path.join(prepared, "HEAD"),
            `ref: refs/heads/${ws.branch}\n`,
          );
          await runGit(ws.repoRoot, ["read-tree", head], {
            env: { GIT_INDEX_FILE: path.join(prepared, "index") },
          });
          await withWorktreeRegistryLock(ws.repoRoot, async () => {
            await mkdir(registrationRoot, { recursive: true });
            let pointerUnchanged = false;
            try {
              pointerUnchanged = readWorktreeGitMetadata(dotGit) === pointer![0];
            } catch {
              // A replaced, removed, or unreadable pointer cannot authorize repair.
            }
            if (
              !(await lstat(registrationRoot)).isDirectory() ||
              existsSync(gitdir) ||
              !pointerUnchanged
            )
              throw new GitError({
                code: "VALIDATION_FAILED",
                message:
                  "The folder changed during recovery. Its files were preserved; retry recovery.",
              });
            await rename(
              prepared,
              path.join(registrationRoot, path.basename(gitdir)),
            );
          });
        } finally {
          await rm(prepared, { recursive: true, force: true });
        }
        if (!(await managedCheckoutIdentityMatches(ws)))
          throw new GitError({
            code: "VALIDATION_FAILED",
            message:
              "The Git connection could not be verified. Your files were preserved.",
          });
        adaptations.push(
          "The returned folder was reconnected to Git without changing its files. Previously staged edits are now unstaged.",
        );
      }
      const restoredAt = Date.now();
      updateWorkspace(ws.id, { lastActiveAt: restoredAt });
      const workspace = getWorkspace(ws.id);
      writeWorktreeSeed(workspace);
      return {
        restoredAt,
        conflicts: [],
        path: ws.path,
        branch: ws.branch,
        adaptations,
        workspace,
      };
    },
    "recover",
  );
}

/** Milliseconds per restore phase, for the restore log line. */
type RestoreTimings = Partial<
  Record<"check" | "add" | "apply" | "finish", number>
>;

async function restoreWorkspaceInner(
  workspaceId: string,
  recoverMissing = false,
  timings: RestoreTimings = {},
): Promise<RestoreResult> {
  let phaseStartedAt = Date.now();
  const endPhase = (phase: keyof RestoreTimings) => {
    const now = Date.now();
    timings[phase] = now - phaseStartedAt;
    phaseStartedAt = now;
  };
  const ws = getWorkspace(workspaceId);
  let journal = getWorkspaceLifecycle(workspaceId);
  recoverMissing ||= journal?.payload.recoverMissing === true;
  if (ws.archivedAt == null && !recoverMissing) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `Workspace ${workspaceId} is not archived`,
    });
  }
  if (journal && journal.operation !== "restore") {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `Workspace ${workspaceId} has an interrupted ${journal.operation} operation`,
      remediation: "Restart Zeros to finish recovery, then retry.",
    });
  }
  const adaptations: string[] = journal ? [...journal.adaptations] : [];
  const savedSnapshot = journal?.archiveSnapshot ?? ws.archiveSnapshot;
  if (
    savedSnapshot &&
    !(await readableWorkspaceSnapshot(ws.repoRoot, savedSnapshot))
  ) {
    throw new GitError({
      code: "STASH_FAILED",
      message: "The saved workspace snapshot is unavailable.",
      remediation:
        "Restore the original folder or repository backup. The workspace record and chats were kept; no replacement checkout was created.",
    });
  }

  // Drop only this workspace's exact stale admin entry first. Repository-wide
  // `git worktree prune` can erase missing registrations owned by another
  // Zeros/dev/tool instance and is never appropriate for one restore.
  if (!existsSync(ws.path)) {
    try {
      await removeMissingWorkspaceRegistration(ws);
    } catch {
      // Best effort: the registration remains in `registered` below, so restore
      // safely adapts to a sibling path/branch instead of touching it.
    }
  }
  const registered = new Set(
    (await listWorktreePaths(ws.repoRoot)).map(normalizePathForCompare),
  );

  let targetPath: string;
  let targetBranch: string;
  let createFrom: string | null;
  if (journal) {
    targetPath = journal.targetPath ?? ws.path;
    targetBranch = journal.targetBranch ?? ws.branch;
    createFrom = journal.createFrom;
  } else {
    // Resolve path + branch first, then journal those exact decisions before
    // deleting a stale folder or creating a checkout.
    targetPath = ws.path;
    if (await worktreePathOccupied(ws.path, registered, ws.id)) {
      targetPath = await firstFreeWorktreePath(ws.path, registered, ws.id);
      adaptations.push(
        `The original folder was occupied, so the workspace was restored to "${path.basename(targetPath)}" without changing that folder.`,
      );
    }
    targetBranch = ws.branch;
    createFrom = null;
    const other = getWorkspaceByBranch(ws.repoRoot, ws.branch, ws.id);
    if (other) {
      targetBranch = await firstFreeBranchName(ws.repoRoot, ws.branch);
      createFrom = (await resolveRestoreAnchor(ws)).ref;
    } else if (!(await refExists(ws.repoRoot, `refs/heads/${ws.branch}`))) {
      const anchor = await resolveRestoreAnchor(ws);
      createFrom = anchor.ref;
      adaptations.push(
        `Branch "${ws.branch}" was missing, so it was recreated from ${anchor.label}.`,
      );
    } else if (await branchCheckedOutElsewhere(ws.repoRoot, ws.branch)) {
      targetBranch = await firstFreeBranchName(ws.repoRoot, ws.branch);
      createFrom = ws.branch;
      adaptations.push(
        `Branch "${ws.branch}" was checked out in another workspace, so this one was restored on a new branch "${targetBranch}".`,
      );
    }
    checkBranchReservation(projectForRoot(ws.repoRoot)?.repoSlug || ws.repoSlug, targetBranch, ws.id);
    journal = {
      workspaceId,
      operation: "restore",
      phase: "prepared",
      sourcePath: ws.path,
      targetPath,
      sourceBranch: ws.branch,
      targetBranch,
      createFrom,
      archiveSnapshot: ws.archiveSnapshot ?? null,
      archivedHead: ws.archivedHead ?? null,
      adaptations,
      payload: { recoverMissing },
      includeBranch: false,
      startedAt: Date.now(),
    };
    beginWorkspaceLifecycle(journal);
  }

  if (journal.phase !== "prepared") {
    const registrations = await listWorktreeRegistrations(ws.repoRoot);
    const targetKey = normalizePathForCompare(targetPath);
    const targetIdentityMatches =
      existsSync(targetPath) &&
      registrations.get(targetKey) === targetBranch &&
      (await managedCheckoutIdentityMatches({
        ...ws,
        path: targetPath,
        branch: targetBranch,
      }));
    if (!targetIdentityMatches) {
      // The phase write won a race with an external deletion / crash cleanup.
      // Roll the journal back to its last reproducible point; the snapshot/stash
      // is still retained because final DB commit has not happened.
      updateWorkspaceLifecycleDetails(workspaceId, {
        phase: "prepared",
        adaptations,
        payload: journal.payload,
      });
      journal = { ...journal, phase: "prepared" };
    }
  }

  endPhase("check");
  if (journal.phase === "prepared") {
    const registrations = await listWorktreeRegistrations(ws.repoRoot);
    let targetKey = normalizePathForCompare(targetPath);
    const registeredBranch = registrations.get(targetKey);
    if (registrations.has(targetKey) && registeredBranch !== targetBranch) {
      throw new GitError({
        code: "BRANCH_IN_USE",
        message: `Restore target ${targetPath} is now owned by another worktree`,
        remediation: "Remove that worktree or restart the restore.",
      });
    }
    const registeredTargetIsOurs =
      registrations.has(targetKey) &&
      registeredBranch === targetBranch &&
      existsSync(targetPath) &&
      (await managedCheckoutIdentityMatches({
        ...ws,
        path: targetPath,
        branch: targetBranch,
      }));
    // A plain folder can appear after the restore target was journaled. It is
    // not ours and may contain unrelated user data. The same applies to a stale
    // Git registration whose folder now resolves to another repository. Never
    // clear/adopt either; persist a new sibling decision before creating
    // anything so startup recovery resumes against the same safe path.
    if (
      !registeredTargetIsOurs &&
      (registrations.has(targetKey) ||
        (await worktreePathOccupied(
          targetPath,
          new Set(registrations.keys()),
          ws.id,
        )))
    ) {
      const occupiedPath = targetPath;
      targetPath = await firstFreeWorktreePath(
        occupiedPath,
        new Set(registrations.keys()),
        ws.id,
      );
      adaptations.push(
        `The folder "${path.basename(occupiedPath)}" became occupied, so the workspace was restored to "${path.basename(targetPath)}" without changing that folder.`,
      );
      updateWorkspaceLifecycleDetails(workspaceId, {
        phase: "prepared",
        adaptations,
        payload: journal.payload,
        targetPath,
      });
      journal = { ...journal, targetPath, adaptations };
      targetKey = normalizePathForCompare(targetPath);
    }
    if (!registrations.has(targetKey)) {
      let targetBranchExists = await refExists(
        ws.repoRoot,
        `refs/heads/${targetBranch}`,
      );
      let restoreBranchOwnership =
        createFrom !== null
          ? await restoreBranchOwnershipState(
              ws.repoRoot,
              workspaceId,
              targetBranch,
            )
          : ("absent" as const);
      // A marker without its branch can be reused by recreating the same
      // branch. A mismatch, however, proves somebody advanced/replaced that
      // branch; preserve it and release only our stale hidden marker.
      if (
        restoreBranchOwnership === "branch-missing" ||
        restoreBranchOwnership === "mismatch"
      ) {
        await clearWorkspaceBranchOwnershipMarkerFor(
          ws.repoRoot,
          workspaceId,
          "restore",
        );
        restoreBranchOwnership = "absent";
      }
      const targetBranchHeldElsewhere = [...registrations.entries()].some(
        ([registeredPath, registeredBranch]) =>
          registeredPath !== targetKey && registeredBranch === targetBranch,
      );
      // Branch availability can change after the restore decision was
      // journaled. Re-adapt before `worktree add`: never fail merely because
      // another tool checked out the source branch, and never adopt an
      // unrelated ref that appeared under any branch this operation had planned
      // to create (including the original name after it was found missing).
      const plannedCreationBranchAppeared =
        createFrom !== null &&
        targetBranchExists &&
        restoreBranchOwnership !== "owned";
      if (targetBranchHeldElsewhere || plannedCreationBranchAppeared) {
        const occupiedBranch = targetBranch;
        if (restoreBranchOwnership === "owned") {
          await clearWorkspaceBranchOwnershipMarkerFor(
            ws.repoRoot,
            workspaceId,
            "restore",
          );
        }
        const nextBranch = await firstFreeBranchName(
          ws.repoRoot,
          journal.sourceBranch,
        );
        if (!createFrom) createFrom = occupiedBranch;
        targetBranch = nextBranch;
        targetBranchExists = false;
        adaptations.push(
          targetBranchHeldElsewhere
            ? `Branch "${occupiedBranch}" became checked out elsewhere, so this workspace was restored on a new branch "${targetBranch}".`
            : `The planned restore branch "${occupiedBranch}" became occupied, so this workspace used "${targetBranch}" instead.`,
        );
        updateWorkspaceLifecycleDetails(workspaceId, {
          phase: "prepared",
          adaptations,
          payload: journal.payload,
          targetBranch,
          createFrom,
        });
        journal = {
          ...journal,
          targetBranch,
          createFrom,
          adaptations,
        };
      } else if (!targetBranchExists && !createFrom) {
        // The source branch existed when the intent was written but disappeared
        // before checkout. Recompute and persist the same durable recovery
        // anchor used for an initially-missing branch.
        const anchor = await resolveRestoreAnchor(ws);
        createFrom = anchor.ref;
        adaptations.push(
          `Branch "${targetBranch}" disappeared during restore, so it was recreated from ${anchor.label}.`,
        );
        updateWorkspaceLifecycleDetails(workspaceId, {
          phase: "prepared",
          adaptations,
          payload: journal.payload,
          createFrom,
        });
        journal = { ...journal, createFrom, adaptations };
      }
      await mkdir(path.dirname(targetPath), { recursive: true });
      if (!targetBranchExists) {
        if (!createFrom) {
          throw new GitError({
            code: "GIT_COMMAND_FAILED",
            message: `Restore branch "${targetBranch}" disappeared`,
          });
        }
        if (createFrom !== UNBORN_RESTORE_BASE && !(await revParseCommitOrNull(ws.repoRoot, createFrom))) {
          const missingBase = createFrom;
          const anchor = await resolveRestoreAnchor(ws);
          createFrom = anchor.ref;
          adaptations.push(
            `Restore base "${missingBase}" disappeared, so "${targetBranch}" was recreated from ${anchor.label}.`,
          );
          updateWorkspaceLifecycleDetails(workspaceId, {
            phase: "prepared",
            adaptations,
            payload: journal.payload,
            createFrom,
          });
          journal = { ...journal, createFrom, adaptations };
        }
        if (createFrom !== UNBORN_RESTORE_BASE) {
          assertSafeGitRef(targetBranch, "restore branch");
          assertSafeGitRef(createFrom, "restore base");
          await createOwnedRestoreBranch({
            repoRoot: ws.repoRoot,
            workspaceId,
            branch: targetBranch,
            startPoint: createFrom,
          });
          // A replacement name keeps publishing where the original did.
          await copyWorkspacePushTarget(ws.repoRoot, journal.sourceBranch, targetBranch);
          updateWorkspaceLifecyclePhase(workspaceId, "branch-created");
          journal = { ...journal, phase: "branch-created" };
        }
      }
      // Journal before Git adds the checkout. A crash after add can leave a
      // registered target that the next attempt will reuse without adding it.
      if (!recoverMissing && ws.placement !== "cloud" && !journal.payload.setupRestoreId) {
        const payload = { ...journal.payload, setupRestoreId: randomUUID() };
        updateWorkspaceLifecycleDetails(workspaceId, { phase: journal.phase, adaptations, payload });
        journal = { ...journal, payload };
      }
      if (!targetBranchExists && createFrom === UNBORN_RESTORE_BASE) await addUnbornWorktree(ws.repoRoot, targetBranch, targetPath);
      else await runWorktreeRegistryMutation(ws.repoRoot, ["worktree", "add", targetPath, targetBranch]);
    }
    updateWorkspaceLifecycleDetails(workspaceId, {
      phase: "worktree-created",
      adaptations,
      payload: journal.payload,
    });
    journal = { ...journal, phase: "worktree-created", adaptations };
  }

  endPhase("add");
  // 4. Bring back the uncommitted + untracked work the archive captured.
  let conflicts: string[] = Array.isArray(journal.payload.conflicts)
    ? journal.payload.conflicts.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  let legacyStashApplied = journal.payload.legacyStashApplied === true;
  if (journal.phase === "worktree-created") {
    const snapshot = journal.archiveSnapshot ?? ws.archiveSnapshot ?? null;
    if (snapshot) {
      const archiveBase = journal.archivedHead ?? ws.archivedHead ?? null;
      const applyResult = archiveBase
        ? await applyArchiveSnapshotOntoCurrent(
            targetPath,
            snapshot,
            archiveBase,
          )
        : (await restoreWorktreeFromSnapshot(targetPath, snapshot))
          ? "applied"
          : "unavailable";
      if (applyResult === "conflicted") {
        conflicts = await detectConflictPaths(targetPath);
      } else if (applyResult === "unavailable") {
        throw new GitError({
          code: "STASH_FAILED",
          message: `The saved working-tree snapshot couldn't be applied to ${targetPath}`,
          remediation:
            "The restored checkout, lifecycle journal, and archive snapshot were retained. Repair Git conflicts/metadata and retry; saved work was not discarded.",
          context: { workspaceId, path: targetPath, snapshot },
        });
      }
    } else if (ws.stashRef) {
      // A crash may occur after `stash apply` but before the phase write. A fresh
      // restore checkout is clean, so existing changes mean the apply already
      // landed; never apply the same stash twice.
      const { stdout: statusOut } = await runGit(targetPath, [
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
      ]);
      if (statusOut.length > 0) {
        legacyStashApplied = true;
        conflicts = await detectConflictPaths(targetPath);
      } else {
        try {
          await runGit(targetPath, ["stash", "apply", ws.stashRef]);
          legacyStashApplied = true;
        } catch (err) {
          conflicts = await detectConflictPaths(targetPath);
          if (conflicts.length === 0) {
            throw new GitError({
              code: "STASH_FAILED",
              message: `Failed to apply stash ${ws.stashRef} to ${targetPath}`,
              cause: err,
            });
          }
          legacyStashApplied = true;
        }
      }
    } else if (getWorkspaceMeta(ws.id, "archive.snapshot-deleted.v1")) {
      adaptations.push(
        "The saved snapshot was deleted. Only committed files were restored; chats and messages were kept.",
      );
    } else {
      const recovered = await recoverFromLatestTurnSnapshot(ws, targetPath);
      if (recovered) {
        adaptations.push(
          "Uncommitted work was recovered from the most recent turn checkpoint.",
        );
      }
    }
    const payload = {
      ...journal.payload,
      conflicts,
      legacyStashApplied,
    };
    updateWorkspaceLifecycleDetails(workspaceId, {
      phase: "work-applied",
      adaptations,
      payload,
    });
    journal = {
      ...journal,
      phase: "work-applied",
      adaptations,
      payload,
    };
  }

  endPhase("apply");
  // 5. Persist the (possibly adapted) state and refresh the recovery seed.
  restoreWorkspaceSettings(workspaceId, targetPath);
  const restoredAt = Date.now();
  const setupRestoreId = typeof journal.payload.setupRestoreId === "string" ? journal.payload.setupRestoreId : undefined;
  // The restored checkout is FULL (a pre-mode archive loses its cone here by
  // design, becoming an ordinary full checkout) and nothing whole-tree locks
  // under the concurrent model. Reinstate only the permanent design-dir
  // FENCE — for ANY restored workspace whose checkout carries a design
  // folder, whatever its mode. Non-strict resolution: restore always
  // succeeds; a dangling pointer falls back to what the checkout contains.
  await fenceWorkspaceDesignDirectoryIfPresent({
    path: targetPath,
    repoRoot: ws.repoRoot,
  });
  // Folder-keyed chats, the live workspace row, and journal removal share one
  // SQLite transaction. A stop can therefore observe either the old archived
  // identity or the fully rebound live identity, never chats stranded on an
  // intermediate restore path.
  finishWorkspaceLifecycle(
    workspaceId,
    {
      // Preserve the lifecycle `status` the workspace had before archiving —
      // restore is the exact inverse of archive. Clearing `archivedAt` alone
      // un-archives it (back onto the Dashboard, out of History).
      repoSlug: projectForRoot(ws.repoRoot)?.repoSlug || ws.repoSlug,
      archivedAt: null,
      stashRef: null,
      archivedHead: journal.archivedHead ?? ws.archivedHead ?? null,
      archiveSnapshot: journal.archiveSnapshot ?? ws.archiveSnapshot ?? null,
      lastActiveAt: restoredAt,
      ...(setupRestoreId && { setupState: null }),
      ...(targetPath !== ws.path ? { path: targetPath } : {}),
      ...(targetBranch !== ws.branch ? { branch: targetBranch } : {}),
    },
    () => {
      if (setupRestoreId) setWorkspaceMeta(workspaceId, SETUP_RESTORE_KEY, setupRestoreId);
      forgetArchiveScript(workspaceId);
      if (targetPath !== journal.sourcePath) {
        rebindChatsFolder(journal.sourcePath, targetPath, workspaceId);
      }
      if (getWorkspaceMeta(workspaceId, LOCATED_WORKSPACE_PATH)) {
        setWorkspaceMeta(workspaceId, LOCATED_WORKSPACE_PATH, targetPath);
      }
    },
  );
  await driveFolders()?.open(workspaceId, targetPath, { restore: true });
  await clearWorkspaceBranchOwnershipMarkerFor(
    ws.repoRoot,
    workspaceId,
    "restore",
  );
  // Keep the latest archive as a recovery point even while the checkout is
  // live. The next verified archive replaces it; only explicit deletion drops it.
  if (ws.stashRef && legacyStashApplied && conflicts.length === 0) {
    try {
      await withStashLock(ws.repoRoot, async () => {
        let ref = ws.stashRef as string;
        if (!/^stash@\{/.test(ref)) {
          const { stdout } = await runGit(targetPath, [
            "stash",
            "list",
            "--format=%H",
          ]);
          const idx = stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
            .indexOf(ref);
          ref = idx >= 0 ? `stash@{${idx}}` : "";
        }
        if (ref) await runGit(targetPath, ["stash", "drop", ref]);
      });
    } catch {
      /* cosmetic leaked legacy stash; restored work is already committed */
    }
  }
  // Re-write the recovery seed (app-data; the worktree is fresh after `worktree add`).
  const refreshed = getWorkspace(workspaceId);
  writeWorktreeSeed(refreshed);
  refreshIndexLater(workspaceId, targetPath);
  endPhase("finish");
  return {
    restoredAt,
    ...(setupRestoreId && { setupRestoreId }),
    conflicts,
    path: targetPath,
    branch: targetBranch,
    adaptations,
    workspace: refreshed,
  };
}

/** A saved name can now be a symlink to a different registered checkout.
 * Such a removal may hide the saved entry only. */
async function removalRoot(repoRoot: string, registeredRoot?: string): Promise<string | null> {
  if (!path.isAbsolute(repoRoot)) return null;
  const root = await canonicalExistingPath(repoRoot);
  if (normalizePathForCompare(registeredRemovalRoot(repoRoot)) !== root ||
      (registeredRoot && normalizePathForCompare(registeredRoot) !== root)) return null;
  for (const other of listKnownRepoRoots()) {
    if (normalizePathForCompare(other) !== root &&
        await canonicalExistingPath(other) === root) return null;
  }
  return root;
}

async function removalPointerMatches(ws: Workspace, root: string): Promise<boolean> {
  if (workspacePathIsAbsent(ws.path)) return true;
  try {
    const pointer = readWorktreeGitMetadata(path.join(ws.path, ".git"))?.match(/^gitdir:\s*(.+)$/);
    if (!pointer) return false;
    const admin = path.resolve(ws.path, pointer[1]);
    if (path.dirname(await canonicalExistingPath(admin)) !== path.join(root, ".git", "worktrees")) return false;
    const common = readWorktreeGitMetadata(path.join(admin, "commondir"));
    return !!common && await canonicalExistingPath(path.resolve(admin, common)) === path.join(root, ".git");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return false;
    throw error;
  }
}

export async function repositoryRemovalWorkspaces(repoRoot: string, registeredRoot?: string): Promise<Workspace[] | null> {
  const root = await removalRoot(repoRoot, registeredRoot);
  if (!root) return null;
  const rows = listWorkspaces().filter(row =>
    row.placement !== "cloud" && path.isAbsolute(row.repoRoot));
  const matches = new Set<string>();
  await Promise.all([...new Set(rows.map(row => row.repoRoot))].map(async candidate => {
    if (await canonicalExistingPath(candidate) === root) matches.add(candidate);
  }));
  const owned = rows.filter(row => matches.has(row.repoRoot));
  return (await Promise.all(owned.map(ws => removalPointerMatches(ws, root)))).every(Boolean) ? owned : null;
}

export async function verifyRemovalOwner(workspaceId: string, repoRoot: string, registeredRoot?: string): Promise<Workspace> {
  const ws = getWorkspace(workspaceId);
  const root = await removalRoot(repoRoot, registeredRoot);
  if (!root || ws.placement === "cloud" || !path.isAbsolute(ws.repoRoot) ||
      await canonicalExistingPath(ws.repoRoot) !== root || !(await removalPointerMatches(ws, root))) {
    throw new GitError({ code: "VALIDATION_FAILED", message: "The workspace belongs to another repository." });
  }
  return ws;
}

/** Check before stopping processes and again after they flush their files,
 * before recording deletion intent that would survive a restart. */
async function verifyRepositoryDeletion(opts: DeleteOptions): Promise<Workspace> {
  if (opts.expectedRepoRoot === undefined) return getWorkspace(opts.workspaceId);
  const ws = await verifyRemovalOwner(opts.workspaceId, opts.expectedRepoRoot, opts.registeredRoot);
  const count = await removalChangeCount(ws).catch(() => null);
  if (count === null ? opts.expectedUncommitted !== null : count > (opts.expectedUncommitted ?? 0))
    throw new GitError({ code: "VALIDATION_FAILED", message: "The workspace changed during removal." });
  return ws;
}

/** Delete a workspace. Removes the worktree folder; optionally removes
 *  the local branch. Never touches the remote branch.
 *
 *  `repoRoot` is read off the workspace record. */
export function deleteWorkspace(
  opts: DeleteOptions,
  beforeMutation?: () => Promise<void>,
  beforeCheckoutEviction?: (
    workspaceId: string,
    worktreePath: string,
  ) => Promise<{ resume(): void; retire(): void }>,
): Promise<void> {
  if (opts.missingOnly) {
    return withWorkspaceLifecycleFlight(
      opts.workspaceId,
      "delete",
      () => deleteMissingWorkspaceRecord(opts, beforeMutation),
      "delete-missing",
    );
  }
  return withWorkspaceLifecycleFlight(opts.workspaceId, "delete", async () => {
    const startedAt = Date.now();
    const reaperStartedAt = Date.now();
    if (opts.expectedRepoRoot !== undefined) await verifyRepositoryDeletion(opts);
    await beforeMutation?.();
    const reaperMs = Date.now() - reaperStartedAt;
    await deleteWorkspaceInner(opts, beforeCheckoutEviction);
    console.log(
      `[worktree] deleted ${opts.workspaceId} in ${Date.now() - startedAt}ms ` +
        `(reap=${reaperMs}ms, includeBranch=${opts.includeBranch})`,
    );
  }, opts.expectedRepoRoot === undefined ? "delete" : `delete-from:${opts.expectedRepoRoot}`);
}

/** Every end of a deletion: the workspace row goes last, together with what is erased with it. */
async function deleteWorkspaceRecord(ws: Workspace, eraseChats: DeleteOptions["eraseChats"]): Promise<void> {
  // The copied notes are found by this row, so they go first. A failure keeps the row, and the deletion can go on later.
  if (eraseChats) await deleteArchivedContext(contextOwner(ws));
  deleteWorkspaceWithSettings(ws.id, () => {
    if (eraseChats) {
      hideChatsForErasure(workspaceChats(ws, eraseChats.keep));
      deleteReviewComments([ws.id]);
    }
    deleteWorkspaceRow(ws.id);
  });
  await driveFolders()?.release(ws.id);
  removeWorktreeSeed(ws.path);
}

const journaledErasure = (payload: Record<string, unknown> | undefined): DeleteOptions["eraseChats"] => {
  const value = payload?.eraseChats as { keep?: unknown } | undefined;
  if (!value || typeof value !== "object") return undefined;
  return { keep: Array.isArray(value.keep) ? value.keep.filter((id): id is string => typeof id === "string") : [] };
};

async function deleteMissingWorkspaceRecord(
  { workspaceId, eraseChats }: DeleteOptions,
  beforeMutation?: () => Promise<void>,
): Promise<void> {
  const workspace = getWorkspace(workspaceId);
  const changed = () => new GitError({
    code: "VALIDATION_FAILED",
    message: "The workspace is available for use or recovery. Refresh before deleting it.",
  });
  if (!(await getWorkspaceRecoveryInfo(workspaceId)).deletable) throw changed();
  // Only its agents are stopped, and only when their chats go too.
  if (eraseChats) await beforeMutation?.();
  const current = getWorkspace(workspaceId);
  if (
    current.path !== workspace.path ||
    current.repoRoot !== workspace.repoRoot ||
    current.branch !== workspace.branch ||
    getWorkspaceLifecycle(workspaceId) ||
    !workspacePathIsAbsent(current.path)
  ) throw changed();
  // An external volume can reconnect after this check. Retire only Zeros state
  // so the checkout and Git branch survive.
  await deleteWorkspaceRecord(current, eraseChats);
}

/** Explicit snapshot disposal retains the workspace owner, conversations,
 * branch and history. Bind the destructive intent to the reviewed archive so
 * a delayed dialog cannot discard a newer snapshot. Journal before dropping
 * the ref; startup recovery can finish the same exact intent after a crash. */
export function deleteWorkspaceSnapshot(args: {
  workspaceId: string;
  archiveSnapshot: string;
  archivedAt: number;
}): Promise<Workspace> {
  return withWorkspaceLifecycleFlight(
    args.workspaceId,
    "delete",
    async () => {
      const ws = getWorkspace(args.workspaceId);
      const journal = getWorkspaceLifecycle(ws.id);
      if (
        journal &&
        (journal.operation !== "delete" ||
          journal.payload.snapshotOnly !== true)
      )
        throw new GitError({
          code: "VALIDATION_FAILED",
          message: "Another workspace operation needs to finish first.",
        });
      if (
        ws.archivedAt !== args.archivedAt ||
        ws.archiveSnapshot !== args.archiveSnapshot ||
        ws.archivedAt == null
      )
        throw new GitError({
          code: "VALIDATION_FAILED",
          message:
            "This archive has changed. Review the current snapshot before deleting it.",
        });
      if (!journal)
        beginWorkspaceLifecycle({
          workspaceId: ws.id,
          operation: "delete",
          phase: "prepared",
          sourcePath: ws.path,
          targetPath: null,
          sourceBranch: ws.branch,
          targetBranch: null,
          createFrom: null,
          archiveSnapshot: ws.archiveSnapshot,
          archivedHead: ws.archivedHead ?? null,
          adaptations: [],
          payload: { snapshotOnly: true },
          includeBranch: false,
          startedAt: Date.now(),
        });
      const ref = archiveSnapshotRef(ws.id);
      const pinned = (
        await runGit(ws.repoRoot, [
          "for-each-ref",
          "--format=%(objectname)",
          ref,
        ])
      ).stdout.trim();
      if (pinned)
        await runGit(ws.repoRoot, [
          "update-ref",
          "-d",
          ref,
          args.archiveSnapshot,
        ]);
      finishWorkspaceLifecycle(
        ws.id,
        { archiveSnapshot: null, stashRef: null },
        () =>
          setWorkspaceMeta(
            ws.id,
            "archive.snapshot-deleted.v1",
            String(Date.now()),
          ),
      );
      const workspace = getWorkspace(ws.id);
      writeWorktreeSeed(workspace);
      return workspace;
    },
    "delete-snapshot",
  );
}

async function deleteWorkspaceInner(
  opts: DeleteOptions,
  beforeCheckoutEviction?: (
    workspaceId: string,
    worktreePath: string,
  ) => Promise<{ resume(): void; retire(): void }>,
): Promise<void> {
  const ws = await verifyRepositoryDeletion(opts);
  const repoRoot = ws.repoRoot;
  let stagedWorktree: PreparedDirectoryEviction | null = null;
  let journal = getWorkspaceLifecycle(ws.id);
  const eraseChats = opts.eraseChats ?? journaledErasure(journal?.payload);
  if (journal?.payload.snapshotOnly === true)
    throw new GitError({
      code: "VALIDATION_FAILED",
      message:
        "Finish deleting the saved snapshot before deleting this workspace.",
    });
  await driveFolders()?.open(ws.id, ws.path, { removing: true });
  if (isAdoptedWorkspace(ws.id)) {
    // Adoption is registry-only regardless of where the external tool happened
    // to place its worktree. A path under Zeros' root is not ownership proof.
    if (journal) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: `Workspace ${ws.id} has an interrupted ${journal.operation} operation`,
        remediation: "Restart Zeros to finish recovery, then retry.",
      });
    }
    await deleteArchiveSnapshotRef(repoRoot, ws.id);
    await deleteWorkspaceRecord(ws, eraseChats);
    return;
  }
  if (
    hasManagedWorkspaceLocation(ws) &&
    existsSync(ws.path) &&
    !(await workspaceOwnsManagedCheckout(ws.id))
  ) {
    // The registered checkout disappeared and another folder/worktree now owns
    // the stale path. Explicit deletion still removes the Zeros record, but it
    // must behave like "remove from Zeros": preserve that folder and every
    // branch. A restore/create journal may own a different target checkout, so
    // leave those for recovery instead of manufacturing an orphan.
    if (journal?.operation === "restore" || journal?.operation === "create") {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: `Workspace ${ws.id} has an interrupted ${journal.operation} operation`,
        remediation: "Restart Zeros to finish recovery, then retry deletion.",
      });
    }
    await deleteArchiveSnapshotRef(repoRoot, ws.id);
    await deleteWorkspaceRecord(ws, eraseChats);
    return;
  }
  if (journal && journal.operation !== "delete") {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: `Workspace ${ws.id} has an interrupted ${journal.operation} operation`,
      remediation: "Restart Zeros to finish recovery, then retry.",
    });
  }
  const absent = async (folder: string): Promise<boolean> => {
    try {
      await lstat(folder);
      return false;
    } catch (error) {
      if (
        ["ENOENT", "ENOTDIR"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        return true;
      throw error;
    }
  };
  if ((await absent(ws.path)) && (await absent(repoRoot))) {
    // Explicit removal can retire a row whose checkout AND source repo are
    // gone. There is no filesystem/branch cleanup to attempt; preserving the
    // stale row here resurrected it when the same repository was added again.
    await deleteWorkspaceRecord(ws, eraseChats);
    return;
  }
  if (!journal) {
    journal = {
      workspaceId: ws.id,
      operation: "delete",
      phase: "prepared",
      sourcePath: ws.path,
      targetPath: null,
      sourceBranch: ws.branch,
      targetBranch: null,
      createFrom: null,
      archiveSnapshot: ws.archiveSnapshot ?? null,
      archivedHead: ws.archivedHead ?? null,
      adaptations: [],
      payload: eraseChats ? { eraseChats } : {},
      includeBranch: opts.includeBranch,
      startedAt: Date.now(),
    };
    beginWorkspaceLifecycle(journal);
  }
  // Legacy rows without explicit adoption metadata still use managed-root
  // containment as their ownership signal. New adopted rows returned above
  // before reaching this path, even if another tool placed them under the
  // managed root.
  if (journal.phase !== "worktree-removed" || existsSync(ws.path)) {
    if (hasManagedWorkspaceLocation(ws)) {
      if (existsSync(ws.path)) {
        stagedWorktree = await removeManagedWorktreeForLifecycle(
          ws,
          beforeCheckoutEviction,
        );
      } else {
        await removeMissingWorkspaceRegistration(ws);
      }
    }
    updateWorkspaceLifecyclePhase(ws.id, "worktree-removed");
  }
  if (journal.includeBranch && hasManagedWorkspaceLocation(ws) && !getWorkspaceByBranch(ws.repoRoot, ws.branch, ws.id)) {
    // Branch cleanup is subordinate to deletion. A protected/locked branch
    // must not strand a live DB row whose directory was already removed.
    try {
      await runGit(repoRoot, ["branch", "-D", ws.branch]);
    } catch (err) {
      console.warn(
        `[worktree] deleted ${ws.id}, but branch ${ws.branch} remains: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  // Drop the durable archive snapshot ref (if any) so its commit becomes
  // gc-able — best-effort, and a no-op for a workspace that was never archived.
  await deleteArchiveSnapshotRef(repoRoot, opts.workspaceId);
  await deleteWorkspaceRecord(ws, eraseChats);
  stagedWorktree?.commit();
}

/** Scan `git status` for files in a conflict (unmerged) state. Used by
 *  restoreWorkspace to surface a structured list when checkpoint application leaves
 *  markers behind. Uses `-z` so paths with spaces are byte-exact. */
async function detectConflictPaths(worktreePath: string): Promise<string[]> {
  try {
    const { stdout } = await runGit(worktreePath, [
      "status",
      "--porcelain=v1",
      "-z",
      "-uno",
    ]);
    return parsePorcelainZ(stdout)
      .filter(isConflictEntry)
      .map((e) => e.path);
  } catch {
    return [];
  }
}

/** Relocate worktrees from the legacy hidden ~/.zeros/worktrees to the
 *  visible ~/zeros/workspaces. Uses git-native `worktree move` (atomic per
 *  worktree; a failure leaves the source intact + the gitdir pointers valid).
 *  Updates the registry `path` on success. Best-effort + idempotent —
 *  already-relocated worktrees are skipped, and seedFromDisk's dual-root scan
 *  recovers any that couldn't move. Roots default to the real ones; tests pass
 *  tmp dirs (the test seam makes the two equal → a no-op). */
export async function migrateWorktreesToNewRoot(
  legacyRoot: string = legacyWorktreesRoot(),
  newRoot: string = worktreesRoot(),
): Promise<{ moved: number; failed: number }> {
  if (legacyRoot === newRoot) return { moved: 0, failed: 0 };
  let moved = 0;
  let failed = 0;
  for (const ws of listWorkspacesFromDb()) {
    if (!ws.path || !ws.path.startsWith(legacyRoot + path.sep)) continue;
    if (ws.archivedAt != null) continue;
    if (
      isAdoptedWorkspace(ws.id) ||
      getWorkspaceMeta(ws.id, LOCATED_WORKSPACE_PATH)
    ) continue;
    // Recovery owns every path decision while a lifecycle journal exists.
    // Moving it here would leave the durable source/target pointing at a folder
    // that no longer exists and turn a recoverable crash into an orphan.
    if (getWorkspaceLifecycle(ws.id)) continue;
    const newPath = path.join(newRoot, path.relative(legacyRoot, ws.path));
    const publishRelocation = () => {
      // Move folder-keyed durable consumers first. If the process stops before
      // the workspace row update, the next startup repeats this idempotently.
      rebindChatsFolder(ws.path, newPath, ws.id);
      writeWorktreeSeed({ ...ws, path: newPath });
      updateWorkspace(ws.id, { path: newPath });
      removeWorktreeSeed(ws.path);
    };
    try {
      if (!existsSync(ws.path)) {
        // `git worktree move` can complete before the following DB update. Only
        // adopt the destination when both the parent registration and the
        // folder's own Git identity prove it is the same checkout.
        if (!existsSync(newPath)) continue;
        if (
          !(await managedCheckoutIdentityMatches({
            ...ws,
            path: newPath,
          }))
        ) {
          continue;
        }
        publishRelocation();
        moved++;
        continue;
      }
      if (existsSync(newPath)) {
        failed++;
        console.warn(
          `[zeros] worktree relocate skipped for ${ws.id}: destination is occupied (${newPath})`,
        );
        continue;
      }
      if (registeredNestedOwnerPath(ws)) {
        failed++;
        console.warn(
          `[zeros] worktree relocate skipped for ${ws.id}: a separately registered owner is nested under ${ws.path}`,
        );
        continue;
      }
      if (!(await managedCheckoutIdentityMatches(ws))) {
        failed++;
        console.warn(
          `[zeros] worktree relocate skipped for ${ws.id}: source Git identity no longer matches (${ws.path})`,
        );
        continue;
      }
      await mkdir(path.dirname(newPath), { recursive: true });
      await stopIndexRefresh(ws.id);
      await runWorktreeRegistryMutation(ws.repoRoot, [
        "worktree",
        "move",
        ws.path,
        newPath,
      ]);
      publishRelocation();
      moved++;
    } catch (err) {
      failed++;
      console.warn(
        `[zeros] worktree relocate failed for ${ws.id} (${ws.path} → ${newPath}); left in place:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  if (moved > 0) {
    console.log(
      `[zeros] relocated ${moved} worktree(s) to ${newRoot}` +
        (failed ? ` (${failed} failed, left at the old path)` : ""),
    );
  }
  return { moved, failed };
}
