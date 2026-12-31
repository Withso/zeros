// Shared types for the git + GitHub integration layer.
//
// The shape of these objects is the wire contract between Electron main and
// the renderer (and any future remote-control surface). Keep them flat,
// JSON-serializable, and free of method members.

/** Workspace lifecycle status — the five kanban states shown on the Dashboard.
 *  This is the user-facing "intent" of a workspace and the single source of
 *  truth for the status columns.
 *
 *  Automatic transitions: create → "in-progress", PR opened → "in-review",
 *  PR merged → "done" (see `advanceLifecycle`). "backlog" and "cancelled" are
 *  reachable ONLY by an explicit manual set (right-click → Set status).
 *
 *  ARCHIVE IS ORTHOGONAL to status: an archived workspace keeps its lifecycle
 *  status and is identified by `archivedAt != null` (NOT by a status value).
 *  History lists archived rows; the Dashboard lists non-archived rows grouped
 *  by this field. */
export type WorkspaceStatus =
  | "backlog"
  | "in-progress"
  | "in-review"
  | "done"
  | "cancelled";

export type PrState = "draft" | "ready" | "merged" | "closed";
/** The workspace's CURRENT presentation mode — one workspace, two surfaces.
 *
 *  "code" shows the coding workbench; "design" shows the canvas over the same
 *  semantic workspace. This value grants no filesystem or tool authority.
 *  Code actors may continue working outside protected Design territory while
 *  the user views Design. Every workspace still uses the same provisioning
 *  pipeline; the surface is a reversible state changed by
 *  `workspace.setMode` (engine/git/design-mode.ts), not a workspace species.
 *
 *  Persisted canonically in `workspaces.view_mode` and carried explicitly as
 *  `viewMode`. The older `kind` DB/wire field remains a mirrored compatibility
 *  projection during rolling upgrades; neither field is an authorization
 *  input. */
export type WorkspaceViewMode = "code" | "design";
/** Compatibility name retained while call sites migrate to the presentation-
 * only `WorkspaceViewMode` vocabulary. */
export type WorkspaceMode = WorkspaceViewMode;
/** Compatibility alias — `kind` predates explicit `viewMode`. New code should
 *  read `workspaceViewMode(...)`; the wire/DB field remains mirrored only for
 *  older clients and recovery data. */
export type WorkspaceKind = WorkspaceMode;
export type WorkspacePlacement = "local" | "cloud";

/** Read the presentation mode from the legacy persisted/wire field. Keeping
 * this projection explicit prevents authorization code from treating `kind`
 * as an actor role or a write capability. */
export function workspaceViewMode(
  workspace: Pick<Workspace, "kind" | "viewMode">,
): WorkspaceViewMode {
  return workspace.viewMode === "design" ||
    (workspace.viewMode === undefined && workspace.kind === "design")
    ? "design"
    : "code";
}

/** Background setup-script state. NULL/undefined = no setup configured or it
 *  never ran. "running" while the setup PTY is live, then "passed"/"failed" on
 *  exit — or "stopped" when the run ended without a result (the user pressed
 *  Stop setup, or the engine quit mid-run and the orphan was reconciled).
 *  Setup runs in a worktree-scoped PTY AFTER create returns, so a slow
 *  `pnpm install` no longer blocks (or times out) workspace creation. */
export type SetupState = "running" | "passed" | "failed" | "stopped";

export type DetectedTool =
  | "zeros"
  | "cursor"
  | "conductor"
  | "superset"
  | "workmux"
  | "unknown";

export interface Workspace {
  id: string;
  /** Immutable global UUID used by cloud fork/sync protocols. `id` remains the
   * human-readable local compatibility alias and is never rewritten. */
  canonicalId?: string;
  /** Explicit presentation state. Absent only on legacy wire objects and
   * recovery seeds. It never participates in mutation authorization. */
  viewMode?: WorkspaceViewMode;
  /** Legacy presentation projection. Mutable via workspace.setMode and
   * mirrored with `viewMode`; never use it as actor identity or authority.
   * Absent means "code" for pre-design rows. */
  kind?: WorkspaceMode;
  /** Organization that semantically owns this workspace. NULL identifies a
   * device-local Personal workspace, including pre-v31 local workspaces. */
  organizationId?: string | null;
  /** Execution location. Desktop creation currently emits only `local`;
   * `cloud` is reserved for the organization-only provisioner. */
  placement?: WorkspacePlacement;
  /** Permanent number within the owner (`w-310`), never reused. Null only on
   * a row that is not a Local workspace; absent from pre-v46 wire objects. */
  number?: number | null;
  /** The first title one of its chats received; null shows as "Untitled". */
  title?: string | null;
  repoSlug: string;
  /** Absolute path to the repo root (the "main" working tree). Stored
   *  per workspace so archive / restore / delete don't need the caller
   *  to re-supply it. Set at create time, never mutated. */
  repoRoot: string;
  branch: string;
  baseBranch: string;
  path: string;
  status: WorkspaceStatus;
  createdAt: number;
  archivedAt: number | null;
  stashRef: string | null;
  /** Branch tip commit (SHA) captured at archive time — the recovery anchor the
   *  always-succeeds restore uses to recreate the worktree's branch if it was
   *  deleted out-of-band while archived. Null for never-archived rows and
   *  pre-v16 archives. */
  archivedHead?: string | null;
  /** Commit OID of the durable archive snapshot (the whole working tree —
   *  tracked + untracked-not-ignored — captured at archive time into
   *  `refs/zeros/archive/<id>`). Restore overlays it to bring back uncommitted +
   *  untracked work without `git stash`. Null for never-archived rows and pre-v17
   *  (stash-based) archives, which restore via `stashRef`. The latest verified
   *  snapshot and its archivedHead anchor remain after unarchive for recovery. */
  archiveSnapshot?: string | null;
  prNumber: number | null;
  prState: PrState | null;
  prUrl: string | null;
  /** The pull request's title as GitHub last returned it; null until a PR
   *  read, create, sync or rename records it. */
  prTitle?: string | null;
  agentId: string | null;
  lastActiveAt: number | null;
  /** Background setup-script state (see SetupState). Null when no setup is
   *  configured / it never ran. Surfaced in the Setup tab. */
  setupState?: SetupState | null;
  /** Does the worktree folder at `path` have usable Git metadata? Stamped
   *  at list/get time so the renderer can swap in the "Worktree
   *  missing" placeholder when a user has removed the folder out-of-
   *  band (rm -rf, finder trash, parallel tool wiping it). Always
   *  defined coming off the engine; optional in the type only for
   *  backwards-compat with pre-2026-05-28 callers that built Workspace
   *  shapes by hand in tests. */
  present?: boolean;
  /** Cheap "has any work been done here?" flag — a dirty tree OR commits on top
   *  of the base branch. Stamped by workspace.list ONLY when the caller passes
   *  `withChanges` (the Dashboard); undefined otherwise. Drives the Create-PR /
   *  no-button decision on cards + the conversation header. */
  hasChanges?: boolean;
  /** The workspace whose chat created this one through `zeros local`; null or
   *  omitted for a workspace the user created. Read-only, never persisted here. */
  parentWorkspaceId?: string | null;
}

export type FileChangeStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "untracked"
  | "conflicted";

export interface FileChange {
  path: string;
  status: FileChangeStatus;
  /** Present only for renames. */
  oldPath?: string;
}

export interface Hunk {
  filePath: string;
  /** The a-side (pre-image) path from `diff --git a/<old> b/<new>`. Differs
   *  from filePath on a rename; empty when the header couldn't be parsed. Used
   *  by the remote secret filter to drop a rename FROM a secret file. */
  oldFilePath?: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Raw unified-diff body for the hunk, including +/- prefixes. The
   *  renderer parses this for line-level rendering; we don't pre-split
   *  to avoid double work on a hot path. */
  body: string;
}

export interface Commit {
  sha: string;
  abbreviatedSha: string;
  message: string;
  authorName: string;
  authorEmail: string;
  authorDate: number;
  parents: string[];
}

export interface Branch {
  name: string;
  /** Short SHA of the tip commit. */
  tipSha: string;
  /** True if this branch is currently checked out in a worktree (any tool). */
  isCheckedOut: boolean;
  /** The worktree path that owns this branch, if any. */
  worktreePath: string | null;
  /** Best-effort detection of which tool created this branch / worktree. */
  origin: DetectedTool;
  /** Unix ms — last commit time on this branch. */
  lastCommitDate: number;
  /** PR URL if a Zeros workspace has one attached. Null otherwise (we don't
   *  scrape GitHub for non-Zeros branches in v1). */
  prUrl: string | null;
}

export interface PR {
  number: number;
  url: string;
  state: PrState;
  title: string;
  body: string;
  /** GitHub login of the PR author. */
  authorLogin: string;
  baseBranch: string;
  headBranch: string;
  /** Exact PR head generation from GitHub. */
  headSha?: string;
  /** owner/name of the head branch's repository; differs from the base for a
   *  fork pull request and is null when GitHub no longer has that repository. */
  headRepository?: string | null;
  /** "clean" | "dirty" | "blocked" | "unknown" — mirrors Octokit's
   *  pulls.get(mergeable_state). */
  mergeableState: string;
  isMergeable: boolean | null;
  canMerge?: boolean;
  allowedMergeMethods?: Array<"squash" | "merge" | "rebase">;
  baseRepositoryPrivate?: boolean;
  createdAt: number;
  updatedAt: number;
  mergedAt: number | null;
  /** Commit GitHub created for the merge (the squash commit in Zeros' flow). */
  mergeCommitSha?: string | null;
  /** Commits the BASE has that this PR's head doesn't (GitHub compare).
   *  Populated by getPr ONLY when `mergeable_state` is "behind" — powers the
   *  island's "Require branch to be up to date ( N commits behind )" label.
   *  Null/undefined = unknown. */
  behindBy?: number | null;
  /** Pull-request totals (GitHub's pulls.get). Absent from list reads and on
   *  older engines, where Review counts the published diff instead. */
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  authorAvatarUrl?: string | null;
  /** Review's rail. Absent on older engines; empty when there are none. */
  requestedReviewers?: PrPerson[];
  assignees?: PrPerson[];
  labels?: PrLabel[];
  /** GitHub's review decision; null when the base branch requires no review.
   *  Absent when it could not be read (older engines included). */
  reviewDecision?: PrReviewDecision | null;
  /** The PR's place in its base branch's merge queue; null when it is not
   *  queued. Absent when it could not be read (older engines included). */
  mergeQueue?: PrMergeQueueEntry | null;
  /** GitHub auto-merge armed on this PR; null when off. Absent when it could not be read (older engines included). */
  autoMerge?: PrAutoMerge | null;
  /** Whether GitHub lets this connection turn auto-merge on (the repository allows it, the viewer may merge and the
   *  PR is not mergeable yet) or off. Absent when unknown. */
  canEnableAutoMerge?: boolean;
  canDisableAutoMerge?: boolean;
}

export interface PrAutoMerge {
  /** The method GitHub will merge with; null when GitHub reported another. */
  method: "squash" | "merge" | "rebase" | null;
  /** Epoch milliseconds; null when unknown. */
  enabledAt: number | null;
}

export type PrReviewDecision = "approved" | "changes_requested" | "review_required";

/** What deleting a merged PR's head branch did. `skipped` names why it was left (the repository deletes head
 *  branches itself, a fork, the default or a protected branch, moved, or used by another open PR); `failed` never
 *  fails the merge. */
export interface PrBranchDeletion {
  status: "deleted" | "skipped" | "failed";
  branch?: string;
  reason?: string;
}

export interface PrMergeQueueEntry {
  /** 1-based; null when GitHub did not report it. */
  position: number | null;
}

export interface PrPerson {
  login: string;
  avatarUrl: string | null;
}

export interface PrLabel {
  name: string;
  /** Six-digit hex without the #, as GitHub stores it. */
  color: string | null;
}

export interface CreateWorkspaceOptions {
  /** INITIAL mode for the new workspace; defaults to code. Creation always
   *  runs the full code provisioning pipeline (same base ref, seeding, setup);
   *  "design" additionally enters design mode at the end of create — the same
   *  transition workspace.setMode performs on a live workspace. */
  kind?: WorkspaceMode;
  organizationId?: string | null;
  placement?: WorkspacePlacement;
  /** Optional — createWorkspace derives it from the origin URL
   *  (repoSlugFromOriginUrl) when omitted. Callers may pass one to override. */
  repoSlug?: string;
  /** Default base branch is whatever HEAD points to in the repo root. */
  baseBranch?: string;
  /** Original user prompt — used by the background-rename hook
   *  to suggest a semantic branch name. Optional. */
  prompt?: string;
  /** Optional script to run after worktree creation, before the agent
   *  spawns. Path is relative to the repo root. Inherits the user shell
   *  env plus ZEROS_* env vars (see setup-hooks.ts). */
  setupScript?: string;
  /** Untracked files / dirs to copy into the new worktree from the repo
   *  root. Typical use: ".env", ".env.local", "node_modules" (though for
   *  node_modules a symlink is usually better). */
  copyPaths?: string[];
  /** Untracked files / dirs to symlink (vs copy). Faster for large dirs
   *  like node_modules; mutations are shared with the root, which is
   *  usually what you want for dev-server cache reuse. */
  symlinkPaths?: string[];
  /** Bind this workspace to a specific agent at creation time. The
   *  workspace's last_active_at updates whenever this agent spawns
   *  against it. Optional. */
  agentId?: string;
  /** Allow auto-pickup of a repository-resident `.zeros/setup.sh`. Set only on
   *  the LOCAL create path — never for a relay/remote client. Even when set,
   *  auto-run still requires the ZEROS_AUTORUN_SETUP_SH opt-in. */
  allowAutoSetup?: boolean;
  /** "off" (host mode): no remote fetch or ls-remote, no setup or run-on-create,
   *  no file seeding, copy or symlink provisioning, no submodule fetch. The
   *  base must already exist locally. Requests that would need any of those
   *  are refused rather than silently downgraded. */
  automation?: "off";
  /** Host creates only: the accepted remote operation and remote workspace
   *  this create serves, stored with the row and its create journal in one
   *  transaction so recovery can prove which operation made the workspace. */
  hostOperation?: { operationId: string; workspaceId: string };
  /** Host creates only: a branch of GitHub's, fetched just now, that the new branch starts from and pushes to. */
  continues?: { remote: string; branch: string; target: string; pullRequest?: { number: number; url: string } };
  /** Ends the branch's name with six characters of the workspace's id. The
   *  person's other computers count from one too, and publish to one place. */
  uniqueBranch?: true;
}

export interface CreatedWorkspace {
  /** Optional Local engine receipt, valid only for this create. */
  baseRefresh?: string;
  workspaceId: string;
  branch: string;
  path: string;
  status: WorkspaceStatus;
  /** The workspace's permanent number within its owner (`w-<n>`). */
  number?: number;
  /** The resolved setup command to run in the background after create, or null
   *  when the repo has no setup configured (or this is a remote create, which
   *  never runs host shell). The engine spawns the setup PTY from this; the
   *  renderer can use its presence to open the Setup tab by default. */
  setupCommand?: string | null;
  /** Present when the create ran with every repository automation disabled;
   *  the engine then starts no background setup, submodule fetch or actions. */
  automation?: "off";
}

export type WorkspaceCleanupMode = "idle-only" | "stop-processes";

export interface ArchiveOptions {
  keepBranch?: boolean;
  /** Engine census under the lifecycle flight, including starts still awaiting a PTY. */
  archiveInUse?(workspaceId: string, worktreePath: string): boolean;
  confirmedUnpushedHead?: string;
  /** Submodules whose unsaved work the person agreed to lose. */
  confirmedSubmodules?: string[];
  /** The host receives question hashes before it reconstructs the loss details on this checkout. */
  remoteAnswer?: { workspaceId: string; confirmed: readonly string[] };
  confirmedLoss?: import("@zeros/protocol/remote-archive").ArchiveLoss;
  mergedPullRequest?: { number: number; head: string; branch?: string };
  /** On a host: how the archive script runs for the person who archives. Null: they may not run scripts, so it is left out,
   *  and a required one stops the archive. Without it the script runs as in Local. */
  runScript?: ((script: { command: string; timeoutMs: number }) => Promise<void>) | null;
  workspaceId: string;
  /** Legacy flag. Archive now ALWAYS captures the working tree into a durable
   *  per-workspace snapshot ref (uncommitted + untracked), since the snapshot is
   *  cheap (content-addressed) and the whole point is to never lose work — so
   *  this no longer gates anything. Kept for wire/API compatibility. */
  stashUncommitted: boolean;
}

export interface ArchiveResult {
  archivedAt: number;
  /** Legacy stash SHA. Null for v17+ archives (which use `archiveSnapshot`); only
   *  populated when the legacy stash path ran. */
  stashRef: string | null;
  /** Commit OID of the durable archive snapshot (`refs/zeros/archive/<id>`), or
   *  null only for a compatible legacy archive row without a snapshot. A new
   *  archive never removes a dirty worktree unless this checkpoint exists. */
  archiveSnapshot: string | null;
  /** Authoritative row after the archive transaction commits. Renderer caches
   * use it to move the same object from Live to Archived without a refetch gap. */
  workspace: Workspace;
  /** An optional archive script failed and the archive went ahead: its error. */
  archiveScriptError?: string;
  /** There is an archive script, and `runScript` left it out. */
  archiveScriptSkipped?: true;
}

export interface RestoreResult {
  setupRestoreId?: string;
  restoredAt: number;
  /** List of paths with conflicts during stash-apply. Empty when clean. */
  conflicts: string[];
  /** The path the worktree was restored to. Usually the original `path`; differs
   *  when the original folder was occupied and restore adapted to a fresh sibling
   *  so it could always succeed. */
  path: string;
  /** The branch checked out after restore. Usually the original `branch`; differs
   *  when the original branch was checked out in another worktree and restore
   *  forked a fresh branch off it. */
  branch: string;
  /** Human-readable notes about any adaptation restore made so it could always
   *  succeed (occupied folder → fresh path, branch taken → new branch, branch
   *  deleted → recreated from the saved commit). Empty on a clean restore to the
   *  original path + branch. */
  adaptations: string[];
  /** Authoritative live row after restore (including any adapted path/branch). */
  workspace: Workspace;
}

export interface DeleteOptions {
  expectedRepoRoot?: string;
  registeredRoot?: string;
  expectedUncommitted?: number | null;
  workspaceId: string;
  /** Retire an unavailable workspace record without mutating its Git checkout. */
  missingOnly?: boolean;
  /** When true, also delete the local branch with `git branch -D`. The
   *  remote branch is never touched. */
  includeBranch: boolean;
  /** A person deletes the workspace here: its chats, review comments and archived notes go for good. Left out when the
   *  owner of another computer removes one: the chats stay. `keep` names chats that are shown elsewhere. */
  eraseChats?: { keep: string[] };
}
