import { readDesktopTranscript } from "./workspace-transcript-attachment";
import type { ChatSpeed } from "@zeros/protocol/codex-service-tiers";
import type { AttachmentTransferOptions } from "@zeros/protocol/attachment-policy";
import type { WorkspaceErrorMessage } from "@zeros/protocol";
import { CloudV2HistoryStateSchema, type CloudV2HistoryState } from "@zeros/protocol/cloud-v2-relay";
import type {
  ChangesHistory,
  TurnHistoryCursor,
} from "@zeros/protocol/changes-history";

import type { RuntimeClient } from "./ws-client";
import { cloudWorkspaceKey, isCloudWorkspace, parseCloudScopedId } from "./cloud-workspace-key";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { assertNoRemoteIdentity, remoteUnavailableError } from "./cloud-runtime-wire";
import { DESIGN_COMPONENT_BINDINGS_CAPABILITY, DESIGN_COMPONENT_BINDINGS_PARAM, DESIGN_INSTANCE_SLOT_TEXT_CAPABILITY, DESIGN_INSTANCE_SLOT_TEXT_PARAM, DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY, DESIGN_OPTIONS_SHOW_NOTHING_PARAM } from "@zeros/protocol/design-catalog";
import { CLOUD_GITHUB_PR_OPERATIONS } from "@zeros/protocol/cloud-github-pr";
import { FILE_SEARCH_OPERATION, FileSearchPageSchema, type FileSearchPage, type FileSearchParams } from "@zeros/protocol/file-search";
import type { GitBlameResult } from "@zeros/protocol/git-review-actions";
import type { GithubIssue, GithubIssueList } from "@zeros/protocol/github-issues";
import type { EncodedSave } from "@zeros/protocol/text-encoding";
import { WORKSPACE_NAME_LIMIT, WORKSPACE_TITLE_CODE_POINTS_FEATURE } from "@zeros/protocol/workspace-display-name";
import { isWorkspaceNumber } from "@zeros/protocol/local-orchestration";
import { MCP_SERVER_OUTPUT_OP, mcpServerOutputSchema, type McpServerOutput } from "@zeros/protocol/agent-extensions";
import { requestCloudGithubPr, cloudGithubPrAuthority, cloudGithubPrRoute } from "../cloud-github-pr";
import { cloudRepositoryRoute, missingCloudRepositoryLayout, type CloudRepositoryRoute } from "./cloud-repository-routing";
import { prepareCloudPromptErasure } from "../cloud-prompt-erasure";
import { WorkspaceRuntimeClient, type ChatSnapshotRefresh } from "./workspace-runtime-client";
import type {
  Workspace,
  WorkspaceRecoveryInfo,
  RestoreResult,
  WorkspaceSetupInfo,
  StatusResult,
  ChangeCounts,
  ChangeLineCounts,
  Hunk,
  DiffFileSummary,
  Commit,
  Branch,
  DiffMode,
  ShowCommitResult,
  PR,
  PrChecksResult,
  PullRequestReading,
  PrCommitSummary,
  PrTimelineItem,
  AuthStatusResult,
  CreatedWorkspace,
  DetectedTool,
  RepoBranchCatalog,
} from "../git";
import type { ReadFileResult, WriteFileResult } from "../files";
import type {
  ContextGraphItemWire,
  ContextGraphListWire,
} from "../context-graph";
import type {
  TurnCommitLink,
  TurnInfo,
  TurnResetResult,
  TurnUndoResult,
  TurnResetMode,
} from "../turns";
import type { AutoFixState } from "../../../../shared/auto-fix";
import type { Project } from "../../state/projects-store";
import type {
  ChatRowWire,
  PersistedMessageWire,
  ChatSummaryWire,
} from "../../features/agent/agent-history-client";
import { trackGitOp } from "../observability/analytics/agent-events";

interface WorkspaceResponseLike {
  type: "WORKSPACE_RESPONSE";
  op: string;
  result: unknown;
}
interface WorkspaceErrorLike {
  type: "WORKSPACE_ERROR";
  op: string;
  code: string;
  message: string;
  /** Remediation hint the engine attaches to structured GitErrors. */
  remediation?: string;
  context?: WorkspaceErrorMessage["context"];
  detail?: WorkspaceErrorMessage["detail"];
}

/** Preserve the engine's code and remediation so isGitErrorShape and humanError can surface the recovery hint. */
export class WorkspaceOpError extends Error {
  readonly code: string;
  readonly remediation?: string;
  readonly context?: WorkspaceErrorMessage["context"];
  /** Cloud worker's closed reason a Git command failed, such as `auth_rejected`. */
  readonly detail?: string;
  constructor(resp: WorkspaceErrorLike) {
    super(resp.message || `workspace op '${resp.op}' failed`);
    this.name = "WorkspaceOpError";
    this.code = resp.code;
    if (resp.remediation) this.remediation = resp.remediation;
    if (resp.context) this.context = resp.context;
    if (typeof resp.detail === "string") this.detail = resp.detail;
  }
}

/** PR creation is tracked by the review tab, and shell commits never cross this bridge. */
const GIT_OP_ANALYTICS: Record<
  string,
  "commit" | "push" | "pull" | "stage" | "unstage" | "discard"
> = {
  "git.commit": "commit",
  "git.push": "push",
  "git.pull": "pull",
  "git.stage": "stage",
  "git.unstage": "unstage",
  "git.discard": "discard",
};

/** Remote Git can outlive even this budget; LONG_LIFECYCLE_OPS echoes DB_CHANGED to refresh the writer. */
const NETWORK_GIT_TIMEOUT_MS = 60_000;

/** A large working tree or slow hooks can stretch local index writes beyond the default. */
const LOCAL_GIT_TIMEOUT_MS = 30_000;

/** Give slow observations time to settle so queued refreshes do not compete with Git still running in the engine. */
const GIT_READ_TIMEOUT_MS = 60_000;

/** Match create's Design-owner queue budget; a transcript read can join that queue to migrate a legacy image. */
const CONTEXT_GRAPH_QUEUE_TIMEOUT_MS = 60_000;

/** Both response and error envelopes carry requestId; classify the correlated error here. */
export async function workspaceOp(
  bridge: RuntimeClient,
  op: string,
  params: Record<string, unknown> = {},
  timeoutMs = 10_000,
  connectedOnly = false,
): Promise<unknown> {
  // Only this client reaches a paired host: any other would hand the request to the Local engine.
  if (!(bridge instanceof WorkspaceRuntimeClient)) assertNoRemoteIdentity({ type: "WORKSPACE_REQUEST", op, params });
  // A cloud pull request request: the repository it is for comes from one place.
  if (CLOUD_GITHUB_PR_OPERATIONS.has(op)) {
    const scope = cloudGithubPrRoute(params.workspaceId, op, params);
    if (scope) {
      const named = scope.repository ? [scope.repository] as const : [] as const;
      if (op === "gh.prCreate") {
        await requestCloudGithubPr(scope.target, "gh.repoAccess", {}, ...named);
        const before = cloudGithubPrAuthority(scope.target, ...named);
        if (!before) throw new Error("Refresh this workspace's GitHub connection before publishing.");
        await workspaceOp(bridge, "workspace.prepareGithub", { workspaceId: scope.repository?.key ?? params.workspaceId, branch: before.branch, baseBranch: before.baseBranch }, 150_000);
        await requestCloudGithubPr(scope.target, "gh.repoAccess", {}, ...named);
        const after = cloudGithubPrAuthority(scope.target, ...named);
        if (!after || before.connectionGeneration !== after.connectionGeneration || before.repositoryId !== after.repositoryId ||
          before.repository !== after.repository || before.branch !== after.branch || before.baseBranch !== after.baseBranch)
          throw new Error("Your GitHub connection or branch changed after publishing. Refresh before creating the pull request.");
      }
      return requestCloudGithubPr(scope.target, op, params, ...named);
    }
  }
  let route: CloudRepositoryRoute;
  try {
    const missing = missingCloudRepositoryLayout(op, params);
    if (missing) {
      const { refreshCloudWorkspace } = await import("../../state/cloud-workspace-catalog");
      const loaded = await refreshCloudWorkspace(missing, "access_confirm").catch(() => null);
      if (!loaded || missingCloudRepositoryLayout(op, params)) throw new Error("Couldn’t load this workspace’s repositories. Try again.");
    }
    route = cloudRepositoryRoute(op, params);
  } catch (error) {
    // Editors retry a lost connection. A routing refusal needs attention and keeps the draft.
    if (op !== "file.write" || !isCloudWorkspace(params.workspaceId) || !(error instanceof Error)) throw error;
    return { kind: "error", path: params.path, bytes: 0, error: error.message };
  }
  if (route.kind === "one") params = route.params;
  else if (route.kind === "each")
    return route.merge(await Promise.all(route.requests.map(request => workspaceOp(bridge, op, request.params, timeoutMs, connectedOnly))));
  if (op === "git.status" && params.includeFirstPush === true && isCloudWorkspace(params.workspaceId)) {
    // The relay only admits an execution context for the second request, when
    // the worker cannot settle the push destination from its own checkout.
    const local = await workspaceOp(bridge, op, { ...params, includeFirstPush: false, checkFirstPushLocally: true },
      timeoutMs, connectedOnly) as StatusResult & { firstPushProbeNeeded?: boolean };
    if (local?.firstPushProbeNeeded === false)
      return { ...local, firstPush: null, firstPushRequired: false, firstPushProbeUnavailable: false };
  }
  const tracked = GIT_OP_ANALYTICS[op];
  const request = { type: "WORKSPACE_REQUEST" as const, op, params };
  const resp = (await (connectedOnly
    ? bridge.requestConnected(request, timeoutMs)
    : bridge.request(request, timeoutMs))) as WorkspaceResponseLike | WorkspaceErrorLike;
  if (resp.type === "WORKSPACE_ERROR") {
    const err = new WorkspaceOpError(resp);
    if (tracked) trackGitOp({ op: tracked, outcome: "error", error: err });
    throw err;
  }
  if (tracked) trackGitOp({ op: tracked, outcome: "ok" });
  return resp.result;
}


export async function bridgeTurnsList(
  bridge: RuntimeClient,
  workspaceId: string,
  options?: {
    limit?: number;
    offset?: number;
    before?: number;
    after?: TurnHistoryCursor;
  },
): Promise<TurnInfo[]> {
  const r = (await workspaceOp(bridge, "turns.list", {
    workspaceId,
    ...options,
  })) as { turns?: TurnInfo[] } | undefined;
  return r?.turns ?? [];
}

/** Which of this workspace's turns made each commit (full SHAs, ≤250). */
export async function bridgeTurnsCommits(
  bridge: RuntimeClient,
  workspaceId: string,
  shas: string[],
): Promise<TurnCommitLink[]> {
  const r = (await workspaceOp(bridge, "turns.commits", { workspaceId, shas })) as
    | { commits?: TurnCommitLink[] }
    | undefined;
  return r?.commits ?? [];
}

export async function bridgeTurnsGet(
  bridge: RuntimeClient,
  chatId: string,
  turnId: string,
): Promise<TurnInfo | null> {
  const r = (await workspaceOp(bridge, "turns.get", { chatId, turnId })) as
    | { turn?: TurnInfo | null }
    | undefined;
  return r?.turn ?? null;
}

export async function bridgeTurnsDiff(
  bridge: RuntimeClient,
  args: { chatId: string; turnId: string; path?: string },
): Promise<string> {
  const r = (await workspaceOp(bridge, "turns.diff", args)) as
    | { patch?: string }
    | undefined;
  return r?.patch ?? "";
}

export async function bridgeTurnsReset(
  bridge: RuntimeClient,
  args: { chatId: string; turnId: string; mode?: TurnResetMode | "prepareEdit" | "editResult"; edit?: boolean },
): Promise<TurnResetResult> {
  // Reset can touch many files (snapshot + per-path merge) — allow more time.
  return (await workspaceOp(
    bridge,
    "turns.reset",
    args,
    60_000,
  )) as TurnResetResult;
}

export async function bridgeTurnsUndoReset(
  bridge: RuntimeClient,
  args: { resetId: string; sequence?: string },
): Promise<TurnUndoResult> {
  const r = (await workspaceOp(bridge, "turns.undoReset", args, 60_000)) as
    | Partial<TurnUndoResult>
    | undefined;
  return {
    restored: r?.restored ?? [],
    transcriptRestored: r?.transcriptRestored ?? false,
    messagesRestored: r?.messagesRestored ?? 0,
  };
}

/** The engine accepts team settings only from its Local client so paired devices cannot plant them. */
export async function bridgeTeamSetContext(
  bridge: RuntimeClient,
  args: {
    teamId: string | null;
    doc: Record<string, unknown> | null;
    /** The selection's cloud organization, for Local chats' MCP servers. */
    mcpOrganizationId?: string | null;
  },
): Promise<void> {
  await workspaceOp(bridge, "team.setContext", args);
}

/** List the engine's workspaces over the bridge. Returns the engine's
 * `{ workspaces }` payload, including the synthetic `local-main`
 * primary-checkout entry. */
export async function requestWorkspaceList(
  bridge: RuntimeClient,
): Promise<Workspace[]> {
  const result = (await workspaceOp(bridge, "workspace.list")) as
    | { workspaces?: Workspace[]; confirmedLocalWorkspaces?: boolean }
    | undefined;
  // Code and Design still share the native checkout and agent cwd; keep both in host workspace lookups.
  const workspaces = result?.workspaces ?? [];
  if (result?.confirmedLocalWorkspaces !== false) return workspaces;
  // A confirmed cloud catalog publishes before Local answers on launch. Id
  // lookups need Local's own rows, or a Local folder resolves to its raw path
  // and the engine rejects it as an unknown workspace.
  const local = await requestLocalWorkspaceRows(bridge).catch(() => null);
  if (!local) return workspaces;
  const ids = new Set(local.map((row) => row.id));
  return [...local, ...workspaces.filter((row) => !ids.has(row.id))];
}

async function requestLocalWorkspaceRows(bridge: RuntimeClient): Promise<Workspace[] | null> {
  if (!(bridge instanceof WorkspaceRuntimeClient) || bridge.executionIdentity.kind !== "local") return null;
  const response = await bridge.requestLocalMetadata("workspace.list");
  const rows = response.type === "WORKSPACE_RESPONSE"
    ? (response as unknown as { result?: { workspaces?: unknown } }).result?.workspaces
    : undefined;
  return Array.isArray(rows) ? (rows as Workspace[]) : null;
}

/** The engine prepends synthetic local-main for web clients; the desktop facade strips it. */
export async function bridgeWorkspaceList(
  bridge: RuntimeClient,
  args: {
    status?: string;
    repoSlug?: string;
    archived?: boolean;
    withChanges?: boolean;
  } = {},
): Promise<Workspace[]> {
  return (await bridgeWorkspaceListSnapshot(bridge, args)).workspaces;
}

export interface WorkspaceListSnapshot {
  workspaces: Workspace[];
  confirmedLocalWorkspaces: boolean;
  confirmedCloudWorkspaces?: boolean;
}

export async function bridgeWorkspaceListSnapshot(
  bridge: RuntimeClient,
  args: Exclude<Parameters<typeof bridgeWorkspaceList>[1], undefined> = {},
): Promise<WorkspaceListSnapshot> {
  const result = (await workspaceOp(bridge, "workspace.list", { ...args })) as
    | { workspaces?: Workspace[]; confirmedLocalWorkspaces?: boolean; confirmedCloudWorkspaces?: boolean }
    | undefined;
  return {
    workspaces: result?.workspaces ?? [],
    confirmedLocalWorkspaces: result?.confirmedLocalWorkspaces !== false,
    ...(result?.confirmedCloudWorkspaces === undefined ? {} : { confirmedCloudWorkspaces: result.confirmedCloudWorkspaces }),
  };
}

/** List the engine's projects (Repository panel repos) over the bridge — the
 *  source of truth for clients without the desktop's local boot cache.
 *  The engine seeds these from its known workspaces. */
export async function requestProjectList(
  bridge: RuntimeClient,
): Promise<Project[]> {
  const result = (await workspaceOp(bridge, "project.list")) as
    | { projects?: Project[] }
    | undefined;
  return result?.projects ?? [];
}

// Desktop pushes its curated projects (keyed on repoRoot) so the engine and
// remote clients see repos without a worktree. Host-approved for remote
// clients; a local desktop client is not prompted.

interface ProjectPush {
  canonicalId?: string;
  repoRoot: string;
  repoSlug?: string;
  name?: string;
  originUrl?: string | null;
  originRevision?: number;
}

export async function bridgeProjectUpsert(
  bridge: RuntimeClient,
  p: ProjectPush,
): Promise<Project | null> {
  const result = await workspaceOp(bridge, "project.upsert", { ...p }) as { project?: Project } | undefined;
  return result?.project ?? null;
}

/** Explicit background maintenance; ordinary PR/catalog reads never mutate Git. */
export async function bridgeReconcileGithubRemote(bridge: RuntimeClient, repoRoot: string): Promise<{ project: Project | null; changed: boolean }> {
  return await workspaceOp(bridge, "project.reconcileGithubRemote", { repoRoot }, NETWORK_GIT_TIMEOUT_MS) as { project: Project | null; changed: boolean };
}

export async function bridgeProjectRemove(
  bridge: RuntimeClient,
  repoRoot: string,
  /** Also delete the chats in this folder for good, except the ones to keep. */
  chats?: { folder: string; keep: string[] },
): Promise<void> {
  await workspaceOp(bridge, "project.remove", { repoRoot, ...(chats ? { deleteChats: true, chatFolder: chats.folder, keepChats: chats.keep } : {}) },
    // Their agents are stopped first, as for a workspace.
    chats ? 60_000 : undefined);
}

export async function bridgeProjectRename(
  bridge: RuntimeClient,
  repoRoot: string,
  name: string,
): Promise<void> {
  await workspaceOp(bridge, "project.rename", { repoRoot, name });
}

export async function bridgeProjectBulkUpsert(
  bridge: RuntimeClient,
  projects: ProjectPush[],
): Promise<string[]> {
  const result = await workspaceOp(bridge, "project.bulkUpsert", { projects }) as { skippedRoots?: string[] };
  return result?.skippedRoots ?? [];
}

// Only the Local owner can change relay visibility; a restricted workspace hides its chats as well.

export async function bridgeListRemoteRestricted(
  bridge: RuntimeClient,
): Promise<string[]> {
  const r = (await workspaceOp(
    bridge,
    "workspace.listRemoteRestricted",
    {},
  )) as {
    ids?: string[];
  };
  return Array.isArray(r?.ids) ? r.ids : [];
}

export async function bridgeSetRemoteRestricted(
  bridge: RuntimeClient,
  workspaceId: string,
  restricted: boolean,
): Promise<void> {
  await workspaceOp(bridge, "workspace.setRemoteRestricted", {
    workspaceId,
    restricted,
  });
}

// Per-worktree sparse checkout, LOCAL-ONLY like the restriction list.
// Deselecting a folder removes it for the agent, terminal and Files tab at once;
// reselecting restores it from the object store.

/** Mirror the engine union without importing engine code into the renderer bundle. */
export type WorkingDirectoriesUnsupportedReason =
  | "no-commits"
  | "non-cone"
  | "unrepresentable-name";

const UNSUPPORTED_REASONS = new Set<string>([
  "no-commits",
  "non-cone",
  "unrepresentable-name",
]);

export const WORKING_DIRECTORIES_UNSUPPORTED_COPY: Record<
  WorkingDirectoriesUnsupportedReason,
  string
> = {
  "no-commits": "Needs a git repository with at least one commit.",
  "non-cone":
    "This worktree uses hand-written sparse-checkout patterns. Zeros won't overwrite them.",
  "unrepresentable-name":
    "A tracked folder has a name git can't express as a sparse pattern, so hiding folders here isn't safe.",
};

export interface WorkingDirectoriesWire {
  /** Every top-level tracked directory — the full candidate set. */
  all: string[];
  /** Design folders stay materialized: the engine force-includes them even for legacy pickers. */
  locked: string[];
  /** The subset currently materialized on disk. */
  included: string[];
  sparse: boolean;
  /** False when the checkout can't support this (no commits / not a repo). */
  supported: boolean;
  /** Present exactly when `supported` is false — which of the three obstacles
   *  it is, so the empty state can name the real one. */
  unsupportedReason?: WorkingDirectoriesUnsupportedReason;
  /** Only set reports locally edited paths Git could not remove; the resulting checkout may differ from the selection. */
  leftBehind?: string[];
}

const EMPTY_WORKING_DIRS: WorkingDirectoriesWire = {
  all: [],
  locked: [],
  included: [],
  sparse: false,
  supported: false,
  unsupportedReason: "no-commits",
};

function toWorkingDirs(r: unknown): WorkingDirectoriesWire {
  const v = r as Partial<WorkingDirectoriesWire> | null;
  if (!v || !Array.isArray(v.all) || !Array.isArray(v.included)) {
    return EMPTY_WORKING_DIRS;
  }
  const reason =
    typeof v.unsupportedReason === "string" &&
    UNSUPPORTED_REASONS.has(v.unsupportedReason)
      ? (v.unsupportedReason as WorkingDirectoriesUnsupportedReason)
      : undefined;
  return {
    all: v.all.filter((d): d is string => typeof d === "string"),
    // Legacy engines omit the lock set but still force-include Design directories.
    locked: Array.isArray(v.locked)
      ? v.locked.filter((d): d is string => typeof d === "string")
      : [],
    included: v.included.filter((d): d is string => typeof d === "string"),
    sparse: v.sparse === true,
    supported: v.supported === true,
    // Supply a legacy fallback so unsupported pickers never render an empty explanation.
    ...(v.supported === true
      ? {}
      : { unsupportedReason: reason ?? "no-commits" }),
    ...(Array.isArray(v.leftBehind)
      ? {
          leftBehind: v.leftBehind.filter(
            (d): d is string => typeof d === "string",
          ),
        }
      : {}),
  };
}

export async function bridgeListWorkingDirectories(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<WorkingDirectoriesWire> {
  return toWorkingDirs(
    await workspaceOp(bridge, "workspace.listWorkingDirectories", {
      workspaceId,
    }),
  );
}

export async function bridgeSetWorkingDirectories(
  bridge: RuntimeClient,
  workspaceId: string,
  directories: string[],
): Promise<WorkingDirectoriesWire> {
  return toWorkingDirs(
    await workspaceOp(
      bridge,
      "workspace.setWorkingDirectories",
      { workspaceId, directories },
      // Materializing files can outlast the request; a completed change broadcasts DB_CHANGED to the writer too.
      60_000,
    ),
  );
}

export interface HostDirListing {
  /** The directory that was listed (realpath-resolved). */
  path: string;
  /** Parent directory for "up" navigation, or null at the fs root. */
  parent: string | null;
  /** Immediate child directories (dotfolders excluded), name-sorted. */
  entries: { name: string; path: string }[];
}

/** Browse host directories over the bridge for an optional remote folder
 * picker. `dirPath` empty → the host home directory. */
export async function bridgeListDir(
  bridge: RuntimeClient,
  dirPath?: string,
): Promise<HostDirListing> {
  const r = (await workspaceOp(bridge, "fs.listDir", {
    path: dirPath ?? "",
  })) as Partial<HostDirListing> | undefined;
  return {
    path: typeof r?.path === "string" ? r.path : "",
    parent: typeof r?.parent === "string" ? r.parent : null,
    entries: Array.isArray(r?.entries)
      ? (r.entries as HostDirListing["entries"])
      : [],
  };
}

export async function bridgeWorkspaceBaseRefresh(bridge: RuntimeClient, workspaceId: string, receipt: string, retry: boolean, shown: boolean) {
  return await workspaceOp(bridge, "workspace.baseRefresh", { workspaceId, receipt, retry, shown }, 15_000) as import("../../../../shared/workspace-base-refresh").BaseRefreshResult;
}

export async function bridgeLfsFileState(bridge: RuntimeClient, workspaceId: string, path: string, retry: boolean) {
  const answer = await workspaceOp(bridge, "file.lfsState", { workspaceId, path, retry }, 15_000) as { state: import("../../../../shared/lfs-file-state").LfsFileState };
  return answer.state;
}

export async function bridgeWorkspaceCreate(
  bridge: RuntimeClient,
  args: Record<string, unknown>,
): Promise<unknown> {
  // A full checkout can outlive the default, and the engine continues even after the client times out.
  return workspaceOp(bridge, "workspace.create", { ...args }, 60_000);
}

export interface WorkspaceForkCheckWire {
  /** Git repositories inside the folder that a fork doesn't copy. */
  repositories: string[];
  /** An agent is at work in the folder right now. */
  agentsWorking: boolean;
}

export async function bridgeWorkspaceForkCheck(
  bridge: RuntimeClient,
  /** `agentsOnly` reads no files and names no repositories. */
  args: { workspaceId: string; agentsOnly?: true },
): Promise<WorkspaceForkCheckWire> {
  // Git reads the whole folder once; a large one can outlive the default.
  const r = (await workspaceOp(bridge, "workspace.forkCheck", { ...args }, 30_000)) as Partial<WorkspaceForkCheckWire> | undefined;
  if (!Array.isArray(r?.repositories) || !r.repositories.every((name) => typeof name === "string") || typeof r.agentsWorking !== "boolean")
    throw new Error("workspace.forkCheck: malformed engine response");
  return { repositories: r.repositories, agentsWorking: r.agentsWorking };
}

export interface PreparedWorkspaceCreateWire {
  workspaceId: string;
  path: string;
  repoSlug: string;
  branch: string;
  /** Absent from an engine that predates workspace numbers. */
  number?: number;
}

/** Reserve identity and final path for navigation; prepare creates no files, so disconnecting cannot leave a checkout. */
export async function bridgeWorkspacePrepareCreate(
  bridge: RuntimeClient,
  args: {
    repoRoot: string;
    kind?: "code" | "design";
    repoSlug?: string;
    prompt?: string;
  },
): Promise<PreparedWorkspaceCreateWire> {
  const r = (await workspaceOp(
    bridge,
    "workspace.prepareCreate",
    { ...args },
    10_000,
  )) as Partial<PreparedWorkspaceCreateWire> | undefined;
  if (
    typeof r?.workspaceId !== "string" ||
    typeof r?.path !== "string" ||
    typeof r?.repoSlug !== "string" ||
    typeof r?.branch !== "string"
  ) {
    throw new Error("workspace.prepareCreate: malformed engine response");
  }
  return {
    workspaceId: r.workspaceId,
    path: r.path,
    repoSlug: r.repoSlug,
    branch: r.branch,
    ...(isWorkspaceNumber(r.number) ? { number: r.number } : {}),
  };
}

// Web reads the chat list here; desktop writes through into it. Not
// host-approved: a chat is the user's own metadata.

export async function bridgeChatList(
  bridge: RuntimeClient,
): Promise<ChatRowWire[]> {
  return (await bridgeChatSnapshot(bridge)).chats;
}

export interface ChatSnapshotWire {
  chats: ChatRowWire[];
  /** Complete engine tombstone set, used to reject stale boot-cache rows. */
  chatDeletions: string[];
  confirmedCloudWorkspaces?: string[];
  /** False for a partial cloud publication while Local is cold/reconnecting. */
  confirmedLocalChats?: boolean;
  /** Diagnostics: per cloud workspace key, when (performance.now()) the read behind its rows started. */
  cloudReadAt?: Record<string, number>;
}

export async function bridgeChatSnapshot(
  bridge: RuntimeClient,
  refresh?: ChatSnapshotRefresh,
): Promise<ChatSnapshotWire> {
  const r = (await (refresh && bridge instanceof WorkspaceRuntimeClient
    ? bridge.chatSnapshot(refresh) : workspaceOp(bridge, "chats.list"))) as
    | { chats?: ChatRowWire[]; chatDeletions?: unknown; confirmedCloudWorkspaces?: unknown; confirmedLocalChats?: boolean; cloudReadAt?: unknown }
    | undefined;
  // Failure/malformed data cannot establish an empty workspace or authorize
  // default-chat creation. Keep the last confirmed snapshot and retry later.
  if (!Array.isArray(r?.chats)) throw new Error("Could not read the conversation list");
  return {
    chats: r.chats,
    ...(r.confirmedLocalChats === undefined ? {} : { confirmedLocalChats: r.confirmedLocalChats }),
    confirmedCloudWorkspaces: Array.isArray(r?.confirmedCloudWorkspaces)
      ? r.confirmedCloudWorkspaces.filter((folder): folder is string => typeof folder === "string")
      : [],
    chatDeletions: Array.isArray(r?.chatDeletions)
      ? r.chatDeletions.filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        )
      : [],
    ...(r.cloudReadAt && typeof r.cloudReadAt === "object" ? { cloudReadAt: Object.fromEntries(Object.entries(r.cloudReadAt)
      .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]))) } : {}),
  };
}

export async function bridgeChatUpsert(
  bridge: RuntimeClient,
  chat: ChatRowWire,
): Promise<void> {
  await workspaceOp(bridge, "chats.upsert", { chat });
}

/** Local only: persist `chat` as a child of `parentChatId` (Add child
 *  session) and return the recorded lineage. */
export async function bridgeChatCreateChild(
  bridge: RuntimeClient,
  chat: ChatRowWire,
  parentChatId: string,
): Promise<{ parentChatId: string; rootChatId: string }> {
  const r = (await workspaceOp(bridge, "chats.createChild", { chat, parentChatId })) as
    | { parentChatId?: unknown; rootChatId?: unknown }
    | undefined;
  if (typeof r?.parentChatId !== "string" || typeof r.rootChatId !== "string") {
    throw new Error("Could not link the child session");
  }
  return { parentChatId: r.parentChatId, rootChatId: r.rootChatId };
}

export async function bridgeChatDelete(
  bridge: RuntimeClient,
  id: string,
): Promise<void> {
  const cloud = parseCloudScopedId(id), erase = cloud && prepareCloudPromptErasure({
    organizationId: cloud.organizationId, workspaceId: cloud.workspaceId, chatId: cloud.id,
  });
  await workspaceOp(bridge, "chats.delete", { id });
  if (erase) erase();
}

/** Local only: close a chat that was never used. The engine checks that where it deletes, and archives the chat
 *  otherwise. Only the window knows of a saved draft. */
export async function bridgeChatDeleteUnused(bridge: RuntimeClient, id: string, draft: boolean): Promise<void> {
  await workspaceOp(bridge, "chats.delete", { id, ifUnused: true, draft });
}

export async function bridgeChatClearProviderIdentity(
  bridge: RuntimeClient,
  input: { chatId: string; agentId: string; resumeId: string },
): Promise<boolean> {
  const result = (await workspaceOp(
    bridge,
    "chats.clearProviderIdentity",
    input,
  )) as { ok?: boolean } | undefined;
  return result?.ok === true;
}

/** `unsupported`: a pinned older cloud worker without in-place agent switching. */
export type ChatSwitchAgentOutcome = "switched" | "stale" | "unsupported";

export async function bridgeChatSwitchAgent(
  bridge: RuntimeClient,
  input: {
    chatId: string;
    fromAgentId: string;
    agentId: string;
    model: string | null;
    effort: string;
    fast: boolean;
    speed?: ChatSpeed;
    message?: { msgId: string; kind: string; payload: string; createdAt: number };
  },
): Promise<ChatSwitchAgentOutcome> {
  try {
    const result = (await workspaceOp(bridge, "chats.switchAgent", input, 30_000)) as { ok?: boolean } | undefined;
    return result?.ok === true ? "switched" : "stale";
  } catch (error) {
    if (error instanceof WorkspaceOpError && error.code === "CLOUD_V2_UNSUPPORTED") return "unsupported";
    throw error;
  }
}

export async function bridgeChatBulkUpsert(
  bridge: RuntimeClient,
  chats: ChatRowWire[],
): Promise<void> {
  await workspaceOp(bridge, "chats.bulkUpsert", { chats });
}

/** Prior chats in a folder with a summary (first user message) — the empty-
 *  composer handoff picker, served from the engine. */
export async function bridgeChatSummaries(
  bridge: RuntimeClient,
  folder: string,
  excludeChatId?: string,
): Promise<ChatSummaryWire[]> {
  const r = (await workspaceOp(bridge, "chats.summariesForFolder", {
    folder,
    ...(excludeChatId ? { excludeChatId } : {}),
  })) as { summaries?: ChatSummaryWire[] } | undefined;
  // Coerce only aggregates: an older engine's messageCount does not substitute for userMessageCount; missing strings stay visible.
  return (r?.summaries ?? []).map((s) => ({
    ...s,
    userMessageCount: Number(s.userMessageCount) || 0,
    lastMessageAt: Number(s.lastMessageAt) || 0,
  }));
}

/** What names an Untitled Local chat: its first real prompt and whether the
 *  agent answered it (`chats.titleSeeds`, desktop engine only). */
export interface ChatTitleSeedWire {
  chatId: string;
  messageId: string;
  prompt: string;
  answered: boolean;
}

export async function bridgeChatTitleSeeds(
  bridge: RuntimeClient,
  chatIds: readonly string[],
  workspaceId?: string,
): Promise<ChatTitleSeedWire[]> {
  if (chatIds.length === 0) return [];
  if (chatIds.length > 50 && (isRemoteDestinationValue(workspaceId) || chatIds.some(isRemoteDestinationValue)))
    throw remoteUnavailableError();
  const r = (await workspaceOp(bridge, "chats.titleSeeds", {
    chatIds: chatIds.slice(0, 50), ...(workspaceId ? { workspaceId } : {}),
  })) as
    | { seeds?: unknown }
    | undefined;
  // An older engine does not know the op (it throws); a shape it never sent
  // degrades to nothing rather than a request with a missing prompt.
  return (Array.isArray(r?.seeds) ? r.seeds : []).filter(
    (seed): seed is ChatTitleSeedWire =>
      !!seed &&
      typeof (seed as ChatTitleSeedWire).chatId === "string" &&
      typeof (seed as ChatTitleSeedWire).messageId === "string" &&
      typeof (seed as ChatTitleSeedWire).prompt === "string" &&
      typeof (seed as ChatTitleSeedWire).answered === "boolean",
  );
}

/** Resolve titles with the owning engine; a stopped cloud workspace waits until its next connection. */
export async function bridgeChatTitleSeedsByOwner(
  bridge: RuntimeClient,
  chatIds: readonly string[],
): Promise<ChatTitleSeedWire[]> {
  // Refuse the whole batch before any read: a remote id must not ride in the
  // Local group.
  if (chatIds.some(isRemoteDestinationValue)) throw remoteUnavailableError();
  const local: string[] = [];
  const cloud = new Map<string, string[]>();
  for (const id of chatIds) {
    const owner = parseCloudScopedId(id);
    if (!owner) { local.push(id); continue; }
    const key = cloudWorkspaceKey(owner);
    cloud.set(key, [...(cloud.get(key) ?? []), id]);
  }
  const reads = [bridgeChatTitleSeeds(bridge, local)];
  for (const [key, ids] of cloud) reads.push(bridgeChatTitleSeeds(bridge, ids, key).catch(() => []));
  return (await Promise.all(reads)).flat();
}

/** A transcript row changed since the pull cursor (the message half of delta
 *  sync), tagged with its owning chatId + ord so the client routes + orders it. */
export interface ChatMessageDelta {
  chatId: string;
  msgId: string;
  ord: number;
  kind: string;
  payload: string;
  createdAt: number;
}

/** What `db.pull(since)` returns: the new cursor + the chat rows changed since
 *  the old cursor + the ids of chats deleted since (tombstones) + the messages
 *  changed since + the chatIds whose transcript was cleared/truncated. */
export interface DbPullResult {
  rev: number;
  chats: ChatRowWire[];
  chatDeletions: string[];
  messages: ChatMessageDelta[];
  messageResets: string[];
}

/** Current global rev — a client's cursor right after a full bootstrap load. */
export async function bridgeDbHead(bridge: RuntimeClient): Promise<number> {
  const r = (await workspaceOp(bridge, "db.head")) as
    | { rev?: number }
    | undefined;
  return r?.rev ?? 0;
}

/** Pull only what changed after `since` (chat upserts + deletions). */
export async function bridgeDbPull(
  bridge: RuntimeClient,
  since: number,
): Promise<DbPullResult> {
  const r = (await workspaceOp(bridge, "db.pull", { since })) as
    | Partial<DbPullResult>
    | undefined;
  return {
    rev: typeof r?.rev === "number" ? r.rev : since,
    chats: Array.isArray(r?.chats) ? r.chats : [],
    chatDeletions: Array.isArray(r?.chatDeletions) ? r.chatDeletions : [],
    messages: Array.isArray(r?.messages) ? r.messages : [],
    messageResets: Array.isArray(r?.messageResets) ? r.messageResets : [],
  };
}

export async function bridgeMessageWindow(
  bridge: RuntimeClient,
  chatId: string,
  limit: number,
  before?: number,
  timeoutMs = CONTEXT_GRAPH_QUEUE_TIMEOUT_MS,
): Promise<PersistedMessageWire[]> {
  return (await bridgeMessageWindowSnapshot(bridge, chatId, limit, before, timeoutMs)).messages;
}

export type MessageWindowSnapshot = {
  messages: PersistedMessageWire[];
  source: "local" | "unknown" | "worker" | "control-plane";
  historyState?: CloudV2HistoryState;
  /** Renderer-derived: an unfiltered tail shorter than the requested window. */
  complete?: boolean;
  /** The opening prompt of the turn `messages[0]` belongs
   *  to, when that turn is longer than the contiguous window. */
  turnOpening?: PersistedMessageWire;
};

type MessageWindowResponse = { messages?: PersistedMessageWire[]; projection?: unknown; historyHeads?: unknown; turnOpening?: unknown; historyState?: unknown } | undefined;

function persistedMessageWire(value: unknown): PersistedMessageWire | undefined {
  const row = value as Partial<PersistedMessageWire> | null | undefined;
  return row && typeof row.msgId === "string" && row.msgId.length > 0 && typeof row.kind === "string" &&
    typeof row.payload === "string" && typeof row.createdAt === "number"
    ? { msgId: row.msgId, kind: row.kind, payload: row.payload, createdAt: row.createdAt }
    : undefined;
}


function messageWindowSnapshot(bridge: RuntimeClient, chatId: string, r: MessageWindowResponse, sourceHint?: "worker" | "control-plane"): MessageWindowSnapshot {
  const target = parseCloudScopedId(chatId);
  const turnOpening = persistedMessageWire(r?.turnOpening);
  const confirmed = sourceHint ?? (r && bridge instanceof WorkspaceRuntimeClient ? bridge.historySource(r) : undefined);
  const source = target ? confirmed ?? "unknown" : "local";
  const historyState = target && r?.historyState !== undefined ? CloudV2HistoryStateSchema.parse(r.historyState) : undefined;
  return { messages: r?.messages ?? [], source, ...(historyState ? { historyState } : {}), ...(turnOpening ? { turnOpening } : {}) };
}

export interface ChatPromptIndexEntry {
  msgId: string;
  text: string;
  createdAt: number;
}

/** Every prompt of a chat, oldest-first, as id, time and opening text. Rows
 *  that do not have this shape are dropped. */
export async function bridgeMessagePrompts(
  bridge: RuntimeClient,
  chatId: string,
): Promise<ChatPromptIndexEntry[]> {
  const r = (await workspaceOp(bridge, "messages.prompts", { chatId })) as { prompts?: unknown } | null;
  if (!Array.isArray(r?.prompts)) throw new Error("Could not read the chat's prompts");
  return r.prompts.filter((row): row is ChatPromptIndexEntry => {
    const entry = row as Partial<ChatPromptIndexEntry> | null;
    return typeof entry?.msgId === "string" && entry.msgId.length > 0 &&
      typeof entry.text === "string" && Number.isFinite(entry.createdAt);
  });
}

async function readTranscriptPage(
  bridge: RuntimeClient, chatId: string, limit: number, cursor: { before?: number; beforeMsgId?: string; probe?: true }, timeoutMs: number,
): Promise<MessageWindowSnapshot> {
  const op = cursor.beforeMsgId === undefined ? "messages.window" : "messages.windowOlder";
  const params = { chatId, limit, ...cursor };
  const snapshot = (raw: MessageWindowResponse, source?: "worker" | "control-plane") => {
    const page = messageWindowSnapshot(bridge, chatId, raw, source);
    if (op === "messages.window" && (page.source === "worker" || page.source === "control-plane"))
      page.complete = cursor.before === undefined && !page.turnOpening && Array.isArray(raw?.messages) &&
        raw.messages.length < Math.min(1000, Math.max(1, limit));
    return page;
  };
  const remote = isRemoteDestinationValue(chatId);
  // Only this client routes a remote chat to its host.
  if (remote && !(bridge instanceof WorkspaceRuntimeClient)) throw remoteUnavailableError();
  if (remote || !(bridge instanceof WorkspaceRuntimeClient)) return snapshot(await workspaceOp(bridge, op, params, timeoutMs) as MessageWindowResponse);
  const result = await readDesktopTranscript(bridge, chatId, limit, cursor, timeoutMs, async options => {
    const reply = await bridge.request({ type: "WORKSPACE_REQUEST", op, params }, options) as WorkspaceResponseLike | WorkspaceErrorLike;
    if (reply.type === "WORKSPACE_ERROR") throw new WorkspaceOpError(reply);
    return reply.result as MessageWindowResponse;
  });
  return snapshot(result.window, result.source);
}

export async function bridgeMessageWindowSnapshot(
  bridge: RuntimeClient,
  chatId: string,
  limit: number,
  before?: number,
  timeoutMs = CONTEXT_GRAPH_QUEUE_TIMEOUT_MS,
): Promise<MessageWindowSnapshot> {
  return readTranscriptPage(bridge, chatId, limit, before === undefined ? {} : { before }, timeoutMs);
}

export async function bridgePreviousMessageId(bridge: RuntimeClient, chatId: string, beforeMsgId: string) {
  const local = !parseCloudScopedId(chatId) && !isRemoteDestinationValue(chatId);
  const page = await readTranscriptPage(bridge, chatId, 1, { beforeMsgId, ...(local && { probe: true }) }, CONTEXT_GRAPH_QUEUE_TIMEOUT_MS);
  return page.messages[0]?.msgId;
}

export async function bridgeMessageWindowOlder(
  bridge: RuntimeClient,
  chatId: string,
  limit: number,
  beforeMsgId: string,
  timeoutMs = CONTEXT_GRAPH_QUEUE_TIMEOUT_MS,
): Promise<PersistedMessageWire[]> {
  return (await readTranscriptPage(bridge, chatId, limit, { beforeMsgId }, timeoutMs)).messages;
}

export async function bridgeMessageClear(
  bridge: RuntimeClient,
  chatId: string,
): Promise<void> {
  await workspaceOp(bridge, "messages.clear", { chatId });
}

export async function bridgeMessageTruncateFrom(
  bridge: RuntimeClient,
  chatId: string,
  fromMsgId: string,
): Promise<void> {
  await workspaceOp(bridge, "messages.truncateFrom", { chatId, fromMsgId });
}

/** A full-text search hit. `chatId` lets the UI navigate to the
 *  matching chat; `payload` is the JSON AgentMessage for preview. */
export interface MessageSearchHit {
  chatId: string;
  msgId: string;
  payload: string;
  createdAt: number;
}

/** Cross-chat and cross-agent full-text search over transcripts. A cloud
 *  workspace is searched by its folder, from the history mirror. `chatIds`
 *  searches those chats on this computer, for the best message of each. */
export async function bridgeMessageSearch(
  bridge: RuntimeClient,
  query: string,
  limit?: number,
  folder?: string,
  chatIds?: readonly string[],
): Promise<MessageSearchHit[]> {
  const r = (await workspaceOp(bridge, "messages.search", {
    query,
    ...(limit !== undefined ? { limit } : {}),
    ...(folder !== undefined ? { folder } : {}),
    ...(chatIds !== undefined ? { chatIds } : {}),
  })) as { hits?: MessageSearchHit[] } | undefined;
  return r?.hits ?? [];
}

export interface WorkspaceFileListing {
  truncated?: boolean;
  files: string[];
  /** Absent on older engines; an empty array is a confirmed lack of Design roots. */
  designDirectories?: string[];
}

export async function bridgeWorkspaceFileListing(
  bridge: RuntimeClient,
  workspaceId: string,
  limit?: number,
  connectedOnly = false,
): Promise<WorkspaceFileListing> {
  const result = (await workspaceOp(bridge, "file.tree", {
    workspaceId,
    limit,
    includeDesignDirectories: true,
  }, 10_000, connectedOnly)) as WorkspaceFileListing;
  if (!Array.isArray(result?.files))
    throw new Error("Invalid workspace file listing");
  return result;
}

/** Repo-relative file list under a workspace (gitignore-aware). The engine
 *  filters secret paths for remote clients. */
export async function bridgeFileTree(
  bridge: RuntimeClient,
  workspaceId: string,
  limit?: number,
  options: {
    includeIgnored?: boolean;
    query?: string;
    mentionRevision?: string;
  } = {},
): Promise<string[]> {
  const r = (await workspaceOp(bridge, "file.tree", {
    workspaceId,
    limit,
    ...options,
  })) as { files?: string[] } | undefined;
  if (options.includeIgnored && !Array.isArray(r?.files))
    throw new Error("Invalid workspace mention listing");
  return r?.files ?? [];
}

/** Without dir return collapsed ignored roots; with dir list one level. This reveals ignored paths, so relay callers are refused. */
export async function bridgeIgnoredEntries(
  bridge: RuntimeClient,
  workspaceId: string,
  dir?: string,
  connectedOnly = false,
): Promise<string[]> {
  const r = (await workspaceOp(bridge, "file.ignored", {
    workspaceId,
    ...(dir ? { dir } : {}),
  }, 10_000, connectedOnly)) as { entries?: string[] } | undefined;
  return r?.entries ?? [];
}

/** Read one file's content under a workspace (bounded; secret paths refused
 *  for remote clients). */
export async function bridgeFileRead(
  bridge: RuntimeClient,
  workspaceId: string,
  path: string,
  includeVideo = false,
  streamMedia = false,
  /** The encoding the file was last shown in, when it isn't UTF-8. */
  encoding?: string,
): Promise<ReadFileResult> {
  return (await workspaceOp(bridge, "file.read", {
    workspaceId,
    path,
    // Optional: older runtimes ignore it and return their binary/size fallback;
    // older clients never receive a new result kind from updated runtimes.
    ...(includeVideo ? { includeVideo: true } : {}),
    ...(streamMedia ? { streamMedia: true } : {}),
    ...(encoding ? { encoding } : {}),
  })) as ReadFileResult;
}

/** An image as Git stored it, by blob id: one side of a Changes comparison. */
export async function bridgeFileBlobRead(
  bridge: RuntimeClient,
  workspaceId: string,
  path: string,
  blob: string,
): Promise<ReadFileResult> {
  return (await workspaceOp(bridge, "file.read", { workspaceId, path, blob })) as ReadFileResult;
}

/** One page of a search in the text of a workspace's files. */
export async function bridgeFileSearch(bridge: RuntimeClient, params: FileSearchParams): Promise<FileSearchPage> {
  return FileSearchPageSchema.parse(await workspaceOp(bridge, FILE_SEARCH_OPERATION, params));
}

/** Write one file's content under a workspace (bounded; secret paths refused for
 *  remote clients). Mirrors bridgeFileRead. */
export async function bridgeFileWrite(
  bridge: RuntimeClient,
  workspaceId: string,
  path: string,
  content: string,
  /** Replace the file only while it holds exactly this text. An older cloud
   *  worker ignores it and writes as before. */
  expectedContent?: string,
): Promise<WriteFileResult> {
  return (await workspaceOp(bridge, "file.write", {
    workspaceId,
    path,
    content,
    ...(expectedContent !== undefined ? { expectedContent } : {}),
  })) as WriteFileResult;
}

/** Write a file that isn't UTF-8. A runtime that doesn't know encodings refuses it, because it has no `content`. */
export async function bridgeEncodedFileWrite(
  bridge: RuntimeClient,
  workspaceId: string,
  path: string,
  save: EncodedSave,
): Promise<WriteFileResult> {
  return (await workspaceOp(bridge, "file.write", { workspaceId, path, ...save })) as WriteFileResult;
}

/** Transcripts retain only the returned path; paired clients need this write for attachments, not access to the private context canvas. */
export async function bridgeAttachmentWrite(
  bridge: RuntimeClient,
  workspaceId: string,
  args: AttachmentTransferOptions & {
    chatId?: string | null;
    attachmentId: string;
    base64: string;
    mimeType: string;
    filename: string;
  },
): Promise<{
  absolutePath: string;
  relativePath: string;
  mimeType: string;
  bytes: number;
  skipped?: boolean;
  pending?: boolean;
}> {
  return (await workspaceOp(
    bridge,
    "attachment.write",
    {
      workspaceId,
      ...args,
    },
    // A durable graph write can queue behind Design-owner publication; match the create budget.
    CONTEXT_GRAPH_QUEUE_TIMEOUT_MS,
  )) as {
    absolutePath: string;
    relativePath: string;
    mimeType: string;
    bytes: number;
    skipped?: boolean;
  pending?: boolean;
  };
}

// DESKTOP ONLY, like `file.ignored`: `.context/` holds private workspace
// material, so the engine refuses remote callers. platform/context-graph.ts
// short-circuits them first.

export async function bridgeContextGraphList(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<ContextGraphListWire> {
  const r = (await workspaceOp(bridge, "context.graph.list", {
    workspaceId,
  })) as Partial<ContextGraphListWire> | undefined;
  return {
    exists: r?.exists === true,
    items: Array.isArray(r?.items) ? (r.items as ContextGraphItemWire[]) : [],
    truncated: r?.truncated === true,
  };
}

export async function bridgeContextGraphScaffold(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<{ ok: boolean; created: boolean; error?: string }> {
  const r = (await workspaceOp(
    bridge,
    "context.graph.scaffold",
    { workspaceId },
    CONTEXT_GRAPH_QUEUE_TIMEOUT_MS,
  )) as { ok?: boolean; created?: boolean; error?: string } | undefined;
  return {
    ok: r?.ok === true,
    created: r?.created === true,
    ...(typeof r?.error === "string" ? { error: r.error } : {}),
  };
}

export async function bridgeGitStatus(
  bridge: RuntimeClient,
  workspaceId: string,
  options: { paths?: string[]; includeTracking?: boolean; includeSummary?: boolean; includeFirstPush?: boolean } = {},
): Promise<StatusResult> {
  return (await workspaceOp(
    bridge,
    "git.status",
    {
      workspaceId,
      paths: options.paths,
      includeTracking: options.includeTracking,
      ...(options.includeSummary === undefined ? {} : { includeSummary: options.includeSummary }),
      ...(options.includeFirstPush === true ? { includeFirstPush: true } : {}),
    },
    GIT_READ_TIMEOUT_MS,
  )) as StatusResult;
}

/** Count each real Git comparison after engine-side remote secret filtering. */
export async function bridgeGitChangeCounts(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<ChangeCounts> {
  return (await workspaceOp(
    bridge,
    "git.changeCounts",
    { workspaceId },
    GIT_READ_TIMEOUT_MS,
  )) as ChangeCounts;
}

/** Sum the All Changes comparison only after engine-side remote secret filtering. */
export async function bridgeGitChangeLineCounts(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<ChangeLineCounts> {
  const result = (await workspaceOp(
    bridge,
    "git.changeLineCounts",
    { workspaceId },
    GIT_READ_TIMEOUT_MS,
  )) as Partial<ChangeLineCounts> | undefined;
  // An engine predating this op answers with no totals rather than an error;
  // read that as "nothing to show" instead of NaN reaching the tab.
  return {
    additions: Number(result?.additions) || 0,
    deletions: Number(result?.deletions) || 0,
  };
}

/** Exact "anything worth a PR?" boolean using the All Changes net comparison.
 * Powers the Create-PR button gate without treating a cancelling AD pair as a
 * submit-worthy diff. */
export async function bridgeGitHasChanges(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<boolean> {
  const result = (await workspaceOp(
    bridge,
    "git.hasChanges",
    { workspaceId },
    GIT_READ_TIMEOUT_MS,
  )) as { hasChanges?: boolean } | undefined;
  return result?.hasChanges ?? false;
}

/** Keep the legacy against selector; ref-mode inputs are guarded and remote secret files are removed from both hunks and raw patch. */
export async function bridgeGitDiff(
  bridge: RuntimeClient,
  args: {
    workspaceId: string;
    filePath?: string;
    oldFilePath?: string;
    against?: "index" | "HEAD" | "main";
    mode?: DiffMode;
    base?: string;
    head?: string;
    rawPatch?: boolean;
    fullContext?: boolean;
    ignoreWhitespace?: boolean;
    summaryLimit?: number;
    history?: ChangesHistory;
  },
): Promise<{
  hunks: Hunk[];
  patch?: string;
  files?: DiffFileSummary[];
  summary?: boolean;
}> {
  return (await workspaceOp(
    bridge,
    "git.diff",
    {
      workspaceId: args.workspaceId,
      filePath: args.filePath,
      ...(args.oldFilePath ? { oldFilePath: args.oldFilePath } : {}),
      against: args.against,
      mode: args.mode,
      base: args.base,
      head: args.head,
      rawPatch: args.rawPatch,
      // The desktop's raw patch readers parse the text themselves. Older
      // engines ignore the extra flag and still return both representations.
      ...(args.rawPatch ? { patchOnly: true } : {}),
      ...(args.fullContext ? { fullContext: true } : {}),
      ...(args.ignoreWhitespace ? { ignoreWhitespace: true } : {}),
      summaryLimit: args.summaryLimit,
      ...(args.history ? { history: args.history } : {}),
    },
    GIT_READ_TIMEOUT_MS,
  ).catch((error: unknown) => {
    // Even a single patch can overflow the frame after JSON escaping.
    // Keep the list usable and let each visible file load independently.
    if (args.summaryLimit && error instanceof WorkspaceOpError && error.code === "GIT_OUTPUT_TOO_LARGE") {
      return bridgeGitDiff(bridge, { ...args, summaryLimit: 0 });
    }
    throw error;
  })) as {
    hunks: Hunk[];
    patch?: string;
    files?: DiffFileSummary[];
    summary?: boolean;
  };
}

/** For remote clients, remove commits' sensitive or unparseable paths from both file enumeration and raw patch. */
export async function bridgeGitShow(
  bridge: RuntimeClient,
  args: { workspaceId: string; sha: string },
): Promise<ShowCommitResult> {
  return (await workspaceOp(
    bridge,
    "git.show",
    {
      workspaceId: args.workspaceId,
      sha: args.sha,
    },
    GIT_READ_TIMEOUT_MS,
  )) as ShowCommitResult;
}

/** Who last changed each line of a working-tree file; lines without a range are uncommitted. */
export async function bridgeGitBlame(
  bridge: RuntimeClient,
  args: { workspaceId: string; filePath: string },
): Promise<GitBlameResult> {
  return (await workspaceOp(
    bridge,
    "git.blame",
    { workspaceId: args.workspaceId, filePath: args.filePath },
    GIT_READ_TIMEOUT_MS,
  )) as GitBlameResult;
}

export async function bridgeGitLog(
  bridge: RuntimeClient,
  args: {
    workspaceId: string;
    limit?: number;
    skip?: number;
    since?: number;
    ref?: string;
    base?: string;
  },
): Promise<Commit[]> {
  const r = (await workspaceOp(
    bridge,
    "git.log",
    {
      workspaceId: args.workspaceId,
      limit: args.limit,
      ...(args.skip !== undefined ? { skip: args.skip } : {}),
      since: args.since,
      ref: args.ref,
      base: args.base,
    },
    GIT_READ_TIMEOUT_MS,
  )) as { commits?: Commit[] } | undefined;
  return r?.commits ?? [];
}

export async function bridgeGitBranches(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<Branch[]> {
  const r = (await workspaceOp(bridge, "git.branches", { workspaceId })) as
    | { branches?: Branch[] }
    | undefined;
  return r?.branches ?? [];
}

export async function bridgeGitRemoteBranches(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<Branch[]> {
  const r = (await workspaceOp(bridge, "git.remoteBranches", {
    workspaceId,
  })) as { branches?: Branch[] } | undefined;
  return r?.branches ?? [];
}

// Relay Git writes use the host's workspace restriction list, not per-write approval; denials arrive as WORKSPACE_ERROR.

export async function bridgeGitStage(
  bridge: RuntimeClient,
  args: { workspaceId: string; paths: string[] },
): Promise<void> {
  await workspaceOp(
    bridge,
    "git.stage",
    {
      workspaceId: args.workspaceId,
      paths: args.paths,
    },
    LOCAL_GIT_TIMEOUT_MS,
  );
}

export async function bridgeGitDiscard(
  bridge: RuntimeClient,
  args: { workspaceId: string; paths: string[] },
): Promise<void> {
  await workspaceOp(bridge, "git.discard", {
    workspaceId: args.workspaceId,
    paths: args.paths,
  });
}

export async function bridgeGitUnstage(
  bridge: RuntimeClient,
  args: { workspaceId: string; paths: string[] },
): Promise<void> {
  await workspaceOp(bridge, "git.unstage", {
    workspaceId: args.workspaceId,
    paths: args.paths,
  });
}

export async function bridgeGitCommit(
  bridge: RuntimeClient,
  args: {
    workspaceId: string;
    message: string;
    files?: string[];
    amend?: boolean;
  },
): Promise<{ sha: string; branch: string }> {
  return (await workspaceOp(
    bridge,
    "git.commit",
    {
      workspaceId: args.workspaceId,
      message: args.message,
      files: args.files,
      amend: args.amend,
    },
    LOCAL_GIT_TIMEOUT_MS,
  )) as { sha: string; branch: string };
}

export async function bridgeGitPush(
  bridge: RuntimeClient,
  args: {
    workspaceId: string;
    setUpstream?: boolean;
    force?: boolean;
    remote?: string;
    firstCommitTo?: string;
  },
): Promise<{ remoteRef: string; ahead: number; behind: number }> {
  return (await workspaceOp(
    bridge,
    "git.push",
    {
      workspaceId: args.workspaceId,
      setUpstream: args.setUpstream,
      force: args.force,
      remote: args.remote,
      ...(args.firstCommitTo === undefined ? {} : { firstCommitTo: args.firstCommitTo }),
    },
    NETWORK_GIT_TIMEOUT_MS,
  )) as { remoteRef: string; ahead: number; behind: number };
}

/** Local only: answer the engine's offer to use HTTPS for a repository whose
 * GitHub SSH connection was blocked. */
export async function bridgeGitGithubHttps(
  bridge: RuntimeClient,
  args: { workspaceId: string; offerId: string; choice: "https" | "not-now" },
): Promise<void> {
  await workspaceOp(bridge, "git.githubHttps", { ...args });
}

export async function bridgeGitPull(
  bridge: RuntimeClient,
  args: {
    workspaceId: string;
    strategy?: "rebase" | "merge";
    autoStash?: boolean;
    remote?: string;
  },
): Promise<{ applied: number; conflicts: string[] }> {
  return (await workspaceOp(
    bridge,
    "git.pull",
    {
      workspaceId: args.workspaceId,
      strategy: args.strategy,
      autoStash: args.autoStash,
      remote: args.remote,
    },
    NETWORK_GIT_TIMEOUT_MS,
  )) as { applied: number; conflicts: string[] };
}

export async function bridgeGitRebase(
  bridge: RuntimeClient,
  args: { workspaceId: string; ontoBranch: string; autoStash?: boolean },
): Promise<{ applied: number; conflicts: string[] }> {
  return (await workspaceOp(
    bridge,
    "git.rebase",
    {
      workspaceId: args.workspaceId,
      ontoBranch: args.ontoBranch,
      autoStash: args.autoStash,
    },
    NETWORK_GIT_TIMEOUT_MS,
  )) as { applied: number; conflicts: string[] };
}

export async function bridgeGitFetch(
  bridge: RuntimeClient,
  args: { workspaceId: string; prune?: boolean; remote?: string; unshallow?: boolean },
): Promise<{ summary: string; historyLimited?: true }> {
  return (await workspaceOp(
    bridge,
    "git.fetch",
    {
      workspaceId: args.workspaceId,
      prune: args.prune,
      remote: args.remote,
      ...(args.unshallow === undefined ? {} : { unshallow: args.unshallow }),
    },
    args.unshallow ? 90_000 : NETWORK_GIT_TIMEOUT_MS,
  )) as { summary: string; historyLimited?: true };
}

export async function bridgeGitStashSave(
  bridge: RuntimeClient,
  args: { workspaceId: string; message?: string },
): Promise<{ stashRef: string }> {
  return (await workspaceOp(bridge, "git.stashSave", {
    workspaceId: args.workspaceId,
    message: args.message,
  })) as { stashRef: string };
}

export async function bridgeGitStashPop(
  bridge: RuntimeClient,
  args: { workspaceId: string; stashRef: string },
): Promise<{ conflicts: string[] }> {
  return (await workspaceOp(bridge, "git.stashPop", {
    workspaceId: args.workspaceId,
    stashRef: args.stashRef,
  })) as { conflicts: string[] };
}

export async function bridgeGitCheckoutBranch(
  bridge: RuntimeClient,
  args: { workspaceId: string; branchName: string; createIfMissing?: boolean },
): Promise<void> {
  await workspaceOp(bridge, "git.checkoutBranch", {
    workspaceId: args.workspaceId,
    branchName: args.branchName,
    createIfMissing: args.createIfMissing,
  });
}

export async function bridgeGitCreateBranchFrom(
  bridge: RuntimeClient,
  args: { workspaceId: string; sourceBranch: string; newBranchName: string },
): Promise<void> {
  await workspaceOp(bridge, "git.createBranch", {
    workspaceId: args.workspaceId,
    sourceBranch: args.sourceBranch,
    newBranchName: args.newBranchName,
  });
}

/** Only the engine knows the retained branch prefix; an older engine's ok-only reply leaves the caller's optimistic guess. */
export async function bridgeGitRenameBranch(
  bridge: RuntimeClient,
  args: { workspaceId: string; newName: string; expectedBranch?: string; unpublishedOnly?: true },
): Promise<string | null> {
  const result = (await workspaceOp(bridge, "git.renameBranch", {
    workspaceId: args.workspaceId,
    newName: args.newName,
    expectedBranch: args.expectedBranch,
    ...(args.unpublishedOnly ? { unpublishedOnly: true } : {}),
  })) as { branch?: unknown } | null;
  return typeof result?.branch === "string" ? result.branch : null;
}

export async function bridgeGitChangeTargetBranch(
  bridge: RuntimeClient,
  args: { workspaceId: string; newTarget: string; rebase?: boolean },
): Promise<{ baseBranch: string; conflicts: string[] }> {
  return (await workspaceOp(bridge, "git.changeTarget", {
    workspaceId: args.workspaceId,
    newTarget: args.newTarget,
    rebase: args.rebase,
  })) as { baseBranch: string; conflicts: string[] };
}

// The engine resolves workspace-scoped PR metadata without the checkout file filter; host credential mutations stay local.

/** Host's GitHub auth status (takes no workspaceId — probes the host token). */
export async function bridgeGhAuthStatus(
  bridge: RuntimeClient,
  workspaceId?: string,
): Promise<AuthStatusResult> {
  return (await workspaceOp(bridge, "gh.authStatus", workspaceId ? { workspaceId } : {})) as AuthStatusResult;
}

export interface GithubRepositoryOwnerAvatar {
  login: string;
  type: "user" | "org" | null;
  avatarUrl: string;
}

/** The engine validates the checkout's origin; callers do not supply owner/repo. */
export async function bridgeGhRepositoryOwnerAvatar(
  bridge: RuntimeClient,
  repoRoot: string,
): Promise<GithubRepositoryOwnerAvatar | null> {
  return (await workspaceOp(bridge, "gh.repoOwnerAvatar", {
    repoRoot,
  })) as GithubRepositoryOwnerAvatar | null;
}

/** Mirror the repo-access contract without importing engine code into the renderer. */
export interface GithubRepoAccess {
  state: "ok" | "blocked" | "unknown";
  connected?: boolean;
  code?: string;
  message?: string;
  remediation?: string;
}

/** Preflight for the Create PR control: can the selected GitHub connection
 *  actually reach this workspace's remote? Resolves a status object (the engine
 *  never throws for this op) so callers can distinguish a definite refusal from
 *  a probe that simply couldn't complete. */
export async function bridgeGhRepoAccess(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<GithubRepoAccess> {
  return (await workspaceOp(bridge, "gh.repoAccess", {
    workspaceId,
  })) as GithubRepoAccess;
}

export async function bridgeGhPrGet(
  bridge: RuntimeClient,
  args: { workspaceId: string; prNumber: number },
): Promise<PR> {
  return (await workspaceOp(bridge, "gh.prGet", {
    workspaceId: args.workspaceId,
    prNumber: args.prNumber,
  })) as PR;
}

/** Backfill PRs opened outside the engine; null also covers missing remote or authentication. */
export async function bridgeGhPrSync(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<PR | null> {
  return (await workspaceOp(
    bridge,
    "gh.prSync",
    { workspaceId },
    NETWORK_GIT_TIMEOUT_MS,
  )) as PR | null;
}

/** Returns the current snapshot immediately. Older engines ignore the foreground refresh hint. */
export async function bridgeGhPrObserved(bridge: RuntimeClient, workspaceIds?: readonly string[], refresh = false): Promise<PullRequestReading[]> {
  return (await workspaceOp(bridge, "gh.prObserved", { ...(workspaceIds && { workspaceIds }), ...(refresh && { refresh }) })) as PullRequestReading[];
}

/** Where Auto-fix is on, on this Mac. */
export async function bridgeGhAutoFix(bridge: RuntimeClient): Promise<AutoFixState[]> {
  return (await workspaceOp(bridge, "gh.autoFix", {})) as AutoFixState[];
}

export interface AutoFixChange { workspaceId: string; prNumber: number; chatId: string | null; on: boolean }

/** Answers with where it is on now. */
export async function bridgeGhSetAutoFix(bridge: RuntimeClient, change: AutoFixChange): Promise<AutoFixState[]> {
  return (await workspaceOp(bridge, "gh.setAutoFix", { ...change })) as AutoFixState[];
}

/** The person wants this chat's last note about a failed check again. */
export async function bridgeGhAutoFixAgain(bridge: RuntimeClient, chatId: string): Promise<void> {
  await workspaceOp(bridge, "gh.autoFixAgain", { chatId });
}

/** Whose older organization workspaces on this Mac the engine may read, besides the person's own. */
export async function bridgeGhPrOrganizations(bridge: RuntimeClient, organizationIds: readonly string[]): Promise<void> {
  await workspaceOp(bridge, "gh.prOrganizations", { organizationIds });
}

export async function bridgeGhPrChecks(
  bridge: RuntimeClient,
  args: { workspaceId: string; prNumber: number },
): Promise<PrChecksResult> {
  return (await workspaceOp(bridge, "gh.prChecks", {
    workspaceId: args.workspaceId,
    prNumber: args.prNumber,
  })) as PrChecksResult;
}

export async function bridgeGhPrCheckAnnotations(
  bridge: RuntimeClient,
  args: { workspaceId: string; checkRunId: number },
): Promise<unknown> {
  return workspaceOp(
    bridge,
    "gh.prCheckAnnotations",
    { workspaceId: args.workspaceId, checkRunId: args.checkRunId },
    NETWORK_GIT_TIMEOUT_MS,
  );
}

export async function bridgeGhPrCheckLog(
  bridge: RuntimeClient,
  args: { workspaceId: string; checkRunId: number },
): Promise<unknown> {
  return workspaceOp(
    bridge,
    "gh.prCheckLog",
    { workspaceId: args.workspaceId, checkRunId: args.checkRunId },
    NETWORK_GIT_TIMEOUT_MS,
  );
}

export async function bridgeGhPrRerunFailed(
  bridge: RuntimeClient,
  args: { workspaceId: string; prNumber: number; headSha: string },
): Promise<{ rerun: number }> {
  return (await workspaceOp(
    bridge,
    "gh.prRerunFailed",
    { workspaceId: args.workspaceId, prNumber: args.prNumber, headSha: args.headSha },
    NETWORK_GIT_TIMEOUT_MS,
  )) as { rerun: number };
}

export async function bridgeGhPrAutoMerge(
  bridge: RuntimeClient,
  args: { workspaceId: string; prNumber: number; enable: boolean; method?: "squash" | "merge" | "rebase"; expectedHeadSha?: string },
): Promise<{ autoMerge: PR["autoMerge"] }> {
  return (await workspaceOp(
    bridge,
    "gh.prAutoMerge",
    {
      workspaceId: args.workspaceId,
      prNumber: args.prNumber,
      enable: args.enable,
      ...(args.method ? { method: args.method } : {}),
      ...(args.expectedHeadSha ? { expectedHeadSha: args.expectedHeadSha } : {}),
    },
    NETWORK_GIT_TIMEOUT_MS,
  )) as { autoMerge: PR["autoMerge"] };
}

export async function bridgeGhPrCommits(
  bridge: RuntimeClient,
  args: { workspaceId: string; prNumber: number },
): Promise<PrCommitSummary[]> {
  return (await workspaceOp(bridge, "gh.prCommits", {
    workspaceId: args.workspaceId,
    prNumber: args.prNumber,
  })) as PrCommitSummary[];
}

export async function bridgeGhPrReviews(
  bridge: RuntimeClient,
  args: { workspaceId: string; prNumber: number },
): Promise<PrTimelineItem[]> {
  return (await workspaceOp(bridge, "gh.prReviews", {
    workspaceId: args.workspaceId,
    prNumber: args.prNumber,
  })) as PrTimelineItem[];
}

export async function bridgeGhPrCreate(
  bridge: RuntimeClient,
  args: { workspaceId: string; title: string; body: string; draft?: boolean },
): Promise<PR> {
  return (await workspaceOp(
    bridge,
    "gh.prCreate",
    {
      workspaceId: args.workspaceId,
      title: args.title,
      body: args.body,
      draft: args.draft,
    },
    NETWORK_GIT_TIMEOUT_MS,
  )) as PR;
}

export interface GithubOwner {
  login: string;
  type: "user" | "org";
  avatarUrl: string | null;
}

export interface PublishRepoResult {
  originUrl: string;
  htmlUrl: string;
  owner: string;
  repo: string;
}

/** Publish-to-GitHub bridge ops (desktop-only — the engine refuses these for a
 *  relay client). */
export async function bridgeGhListOwners(
  bridge: RuntimeClient,
): Promise<GithubOwner[]> {
  return (await workspaceOp(bridge, "gh.listOwners", {})) as GithubOwner[];
}

export async function bridgeGhCheckRepoName(
  bridge: RuntimeClient,
  args: { owner: string; name: string },
): Promise<{ available: boolean }> {
  return (await workspaceOp(bridge, "gh.checkRepoName", {
    owner: args.owner,
    name: args.name,
  })) as { available: boolean };
}

export async function bridgeGhPublishRepo(
  bridge: RuntimeClient,
  args: { repoRoot: string; name: string; owner?: string; private?: boolean },
): Promise<PublishRepoResult> {
  return (await workspaceOp(bridge, "gh.publishRepo", {
    repoRoot: args.repoRoot,
    name: args.name,
    owner: args.owner,
    private: args.private,
  })) as PublishRepoResult;
}

/** Local-only `git init` + initial commit on an existing folder (no remote). */
export interface InitRepoInPlaceResult {
  branch: string;
  initialized: boolean;
}

export async function bridgeGitInitInPlace(
  bridge: RuntimeClient,
  repoRoot: string,
): Promise<InitRepoInPlaceResult> {
  return (await workspaceOp(bridge, "git.initInPlace", {
    repoRoot,
  })) as InitRepoInPlaceResult;
}

export async function bridgeGhPrUpdate(
  bridge: RuntimeClient,
  args: {
    workspaceId: string;
    prNumber: number;
    title?: string;
    body?: string;
  },
): Promise<PR> {
  return (await workspaceOp(bridge, "gh.prUpdate", {
    workspaceId: args.workspaceId,
    prNumber: args.prNumber,
    title: args.title,
    body: args.body,
  })) as PR;
}

export async function bridgeGhPrMarkReady(
  bridge: RuntimeClient,
  args: { workspaceId: string; prNumber: number },
): Promise<PR> {
  return (await workspaceOp(
    bridge,
    "gh.prMarkReady",
    {
      workspaceId: args.workspaceId,
      prNumber: args.prNumber,
    },
    NETWORK_GIT_TIMEOUT_MS,
  )) as PR;
}

export async function bridgeGhPrMerge(
  bridge: RuntimeClient,
  args: {
    workspaceId: string;
    prNumber: number;
    method: "squash" | "merge" | "rebase";
    expectedHeadSha?: string;
    commitTitle?: string;
    commitMessage?: string;
    deleteBranch?: boolean;
  },
): Promise<{ sha: string; branchDeletion?: { status: "deleted" | "skipped" | "failed"; branch?: string; reason?: string } }> {
  return (await workspaceOp(
    bridge,
    "gh.prMerge",
    {
      workspaceId: args.workspaceId,
      prNumber: args.prNumber,
      method: args.method,
      ...(args.expectedHeadSha ? { expectedHeadSha: args.expectedHeadSha } : {}),
      commitTitle: args.commitTitle,
      commitMessage: args.commitMessage,
      // An older engine ignores it and leaves the branch.
      ...(args.deleteBranch ? { deleteBranch: true } : {}),
    },
    NETWORK_GIT_TIMEOUT_MS,
  )) as { sha: string; branchDeletion?: { status: "deleted" | "skipped" | "failed"; branch?: string; reason?: string } };
}

export async function bridgeGhPrComment(
  bridge: RuntimeClient,
  args: { workspaceId: string; prNumber: number; body: string },
): Promise<{ id: number; url: string }> {
  return (await workspaceOp(bridge, "gh.prComment", {
    workspaceId: args.workspaceId,
    prNumber: args.prNumber,
    body: args.body,
  })) as { id: number; url: string };
}

export async function bridgeGhBranchList(
  bridge: RuntimeClient,
  args: { owner: string; repo: string },
): Promise<import("../git").GithubBranch[]> {
  return (await workspaceOp(bridge, "gh.branchList", { ...args })) as import("../git").GithubBranch[];
}

/** The Mac's GitHub account's repositories, most recently pushed first (Local only). */
export async function bridgeGhRepoList(bridge: RuntimeClient): Promise<import("../git").GithubRepositoryRow[]> {
  return (await workspaceOp(bridge, "gh.repoList", {})) as import("../git").GithubRepositoryRow[];
}

/** A repository's open issues, or one of them whole, through the Mac's GitHub account (Local only). */
export async function bridgeGhIssueList(bridge: RuntimeClient, args: { originUrl: string; search?: string }): Promise<GithubIssueList> {
  return (await workspaceOp(bridge, "gh.issueList", { ...args }, NETWORK_GIT_TIMEOUT_MS)) as GithubIssueList;
}
export async function bridgeGhIssueGet(bridge: RuntimeClient, args: { originUrl: string; number: number }): Promise<GithubIssue> {
  return (await workspaceOp(bridge, "gh.issueGet", { ...args }, NETWORK_GIT_TIMEOUT_MS)) as GithubIssue;
}

export async function bridgeGhPrList(
  bridge: RuntimeClient,
  args: {
    workspaceId?: string;
    owner?: string;
    repo?: string;
    originUrl?: string;
    state?: "open" | "closed" | "all";
  },
): Promise<PR[]> {
  return (await workspaceOp(bridge, "gh.prList", { ...args })) as PR[];
}


export async function bridgeGitReset(
  bridge: RuntimeClient,
  args: {
    workspaceId: string;
    mode: "soft" | "mixed" | "hard";
    ref?: string;
    confirm?: boolean;
  },
): Promise<void> {
  await workspaceOp(bridge, "git.reset", { ...args });
}

export async function bridgeGitRestore(
  bridge: RuntimeClient,
  args: {
    workspaceId: string;
    paths: string[];
    source: string;
    staged?: boolean;
  },
): Promise<void> {
  await workspaceOp(bridge, "git.restore", { ...args });
}

export async function bridgeGitClean(
  bridge: RuntimeClient,
  args: {
    workspaceId: string;
    paths?: string[];
    directories?: boolean;
    confirm: boolean;
  },
): Promise<{ removed: string[] }> {
  return (await workspaceOp(bridge, "git.clean", { ...args })) as {
    removed: string[];
  };
}

export async function bridgeGitMerge(
  bridge: RuntimeClient,
  args: { workspaceId: string; branch: string; noFF?: boolean },
): Promise<{ merged: boolean; conflicts: string[] }> {
  return (await workspaceOp(bridge, "git.merge", { ...args })) as {
    merged: boolean;
    conflicts: string[];
  };
}

export async function bridgeGitCherryPick(
  bridge: RuntimeClient,
  args: { workspaceId: string; sha: string },
): Promise<{ conflicts: string[] }> {
  return (await workspaceOp(bridge, "git.cherryPick", { ...args })) as {
    conflicts: string[];
  };
}

export async function bridgeGitRevert(
  bridge: RuntimeClient,
  args: { workspaceId: string; sha: string },
): Promise<{ conflicts: string[] }> {
  return (await workspaceOp(bridge, "git.revert", { ...args })) as {
    conflicts: string[];
  };
}

export async function bridgeGitContinue(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<{ conflicts: string[]; kind: string }> {
  return (await workspaceOp(bridge, "git.continue", { workspaceId })) as {
    conflicts: string[];
    kind: string;
  };
}

export async function bridgeGitAbort(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<{ kind: string }> {
  return (await workspaceOp(bridge, "git.abort", { workspaceId })) as {
    kind: string;
  };
}

export async function bridgeGitStashApply(
  bridge: RuntimeClient,
  args: { workspaceId: string; stashRef: string },
): Promise<{ conflicts: string[] }> {
  return (await workspaceOp(bridge, "git.stashApply", { ...args })) as {
    conflicts: string[];
  };
}

export async function bridgeGitStashDrop(
  bridge: RuntimeClient,
  args: { workspaceId: string; stashRef: string },
): Promise<void> {
  await workspaceOp(bridge, "git.stashDrop", { ...args });
}

export async function bridgeGitDeleteBranch(
  bridge: RuntimeClient,
  args: { workspaceId: string; branchName: string; force?: boolean },
): Promise<void> {
  await workspaceOp(bridge, "git.deleteBranch", { ...args });
}

export async function bridgeGitStageHunk(
  bridge: RuntimeClient,
  args: { workspaceId: string; patch: string },
): Promise<void> {
  await workspaceOp(bridge, "git.stageHunk", { ...args });
}

export async function bridgeGitUnstageHunk(
  bridge: RuntimeClient,
  args: { workspaceId: string; patch: string },
): Promise<void> {
  await workspaceOp(bridge, "git.unstageHunk", { ...args });
}

export async function bridgeGitDiscardHunk(
  bridge: RuntimeClient,
  args: { workspaceId: string; patch: string },
): Promise<void> {
  await workspaceOp(bridge, "git.discardHunk", { ...args });
}

export async function bridgeGitTagCreate(
  bridge: RuntimeClient,
  args: { workspaceId: string; name: string; ref?: string; message?: string },
): Promise<void> {
  await workspaceOp(bridge, "git.tagCreate", { ...args });
}

export async function bridgeGitTagList(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<string[]> {
  return (await workspaceOp(bridge, "git.tagList", {
    workspaceId,
  })) as string[];
}

export async function bridgeGitTagDelete(
  bridge: RuntimeClient,
  args: { workspaceId: string; name: string },
): Promise<void> {
  await workspaceOp(bridge, "git.tagDelete", { ...args });
}

export async function bridgeGitListAllBranches(
  bridge: RuntimeClient,
  args: { repoSlug: string; repoRoot: string },
): Promise<Branch[]> {
  return (await workspaceOp(bridge, "git.listAllBranches", {
    ...args,
  })) as Branch[];
}

export async function bridgeGitRepoBranchCatalog(
  bridge: RuntimeClient,
  args: { repoRoot: string; remote?: string; fetch?: boolean },
): Promise<RepoBranchCatalog> {
  // Freshening can spend the default budget on fetch plus the bounded HEAD probe.
  return (await workspaceOp(
    bridge,
    "git.repoBranchCatalog",
    { ...args },
    args.fetch ? 20_000 : undefined,
  )) as RepoBranchCatalog;
}

export async function bridgeWorkspaceGet(
  bridge: RuntimeClient,
  workspaceId: string,
  check?: WorkspaceArchiveArgs,
): Promise<Workspace> {
  return (await workspaceOp(bridge, "workspace.get", {
    workspaceId, ...(check && { ...check, archiveCheck: true }),
  })) as Workspace;
}

export async function bridgeWorkspaceRename(bridge: RuntimeClient, workspaceId: string, title: string): Promise<string> {
  const needsCodePoints = title.normalize("NFC").trim().length > WORKSPACE_NAME_LIMIT;
  if (needsCodePoints && !bridge.supportsEngineCapability(WORKSPACE_TITLE_CODE_POINTS_FEATURE, workspaceId)) {
    throw new Error("Use a shorter workspace name or update Zeros on this Mac. The name is too long for this engine.");
  }
  const result = (await workspaceOp(bridge, "workspace.rename", { workspaceId, title }, 10_000, needsCodePoints)) as { title?: string };
  return result.title ?? title;
}

export async function bridgeWorkspaceLifecycleStatus(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<{
  active: boolean;
  operation: "create" | "archive" | "restore" | "delete" | null;
  phase: string | null;
  startedAt: number | null;
}> {
  return (await workspaceOp(bridge, "workspace.lifecycleStatus", {
    workspaceId,
  })) as {
    active: boolean;
    operation: "create" | "archive" | "restore" | "delete" | null;
    phase: string | null;
    startedAt: number | null;
  };
}

export async function bridgeWorkspaceCreateFromBranchStatus(
  bridge: RuntimeClient,
  args: {
    repoRoot: string;
    repoSlug: string;
    branchName: string;
  },
): Promise<{
  active: boolean;
  operation: "create" | "archive" | "restore" | "delete" | null;
  phase: string | null;
  startedAt: number | null;
  workspace: Workspace | null;
}> {
  return (await workspaceOp(bridge, "workspace.createFromBranchStatus", {
    ...args,
  })) as {
    active: boolean;
    operation: "create" | "archive" | "restore" | "delete" | null;
    phase: string | null;
    startedAt: number | null;
    workspace: Workspace | null;
  };
}

export async function bridgeWorkspaceDelete(
  bridge: RuntimeClient,
  { workspaceId, includeBranch, missingOnly, expectedRepoRoot, registeredRoot, expectedUncommitted, keepChats }: {
    workspaceId: string; includeBranch: boolean; missingOnly?: boolean; expectedRepoRoot?: string;
    registeredRoot?: string; expectedUncommitted?: number | null; keepChats?: string[];
  },
): Promise<void> {
  if (missingOnly) {
    // Older engines must reject this intent rather than run unrestricted deletion.
    await workspaceOp(bridge, "workspace.deleteMissing", { workspaceId }, 60_000);
    return;
  }
  if (expectedRepoRoot !== undefined) {
    // An older engine must reject the request instead of ignoring the owner.
    await workspaceOp(bridge, "workspace.deleteFromRepository", { workspaceId, expectedRepoRoot, registeredRoot, expectedUncommitted, keepChats }, 60_000);
    return;
  }
  await workspaceOp(bridge, "workspace.delete", { workspaceId, includeBranch }, 60_000);
}

export async function bridgeWorkspaceSetStatus(
  bridge: RuntimeClient,
  args: { workspaceId: string; status: string },
): Promise<void> {
  await workspaceOp(bridge, "workspace.setStatus", { ...args });
}

export async function bridgeWorkspaceReassignLocalOrganization(
  bridge: RuntimeClient,
  args: { fromOrganizationId: string; toOrganizationId: string | null },
): Promise<{ changes: number; repoSlugs: string[] }> {
  return (await workspaceOp(
    bridge,
    "workspace.reassignLocalOrganization",
    args,
  )) as { changes: number; repoSlugs: string[] };
}

/** Frame records may say a frame shows nothing, report text beside an
 * instance host's children, or carry which controls each main layer reads,
 * only to a renderer that asks. */
/** workspace.setMode's component negotiation: a cloud workspace's goes over the relay, which negotiates none. */
export function showsNothingParam(bridge: RuntimeClient, workspaceId: unknown) {
  return isCloudWorkspace(workspaceId) ? {} : designNegotiationParams(bridge, workspaceId);
}

/** A design.* request's component negotiation, from its engine: Local's, or a cloud VM's Design socket. */
export function designNegotiationParams(bridge: RuntimeClient, workspaceId: unknown) {
  if (typeof workspaceId !== "string") return {};
  return {
    ...(bridge.supportsEngineCapability?.(DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY, workspaceId) ? { [DESIGN_OPTIONS_SHOW_NOTHING_PARAM]: true } : {}),
    ...(bridge.supportsEngineCapability?.(DESIGN_INSTANCE_SLOT_TEXT_CAPABILITY, workspaceId) ? { [DESIGN_INSTANCE_SLOT_TEXT_PARAM]: true } : {}),
    ...(bridge.supportsEngineCapability?.(DESIGN_COMPONENT_BINDINGS_CAPABILITY, workspaceId) ? { [DESIGN_COMPONENT_BINDINGS_PARAM]: true } : {}),
  };
}

export async function bridgeWorkspaceSetMode(
  bridge: RuntimeClient,
  args: { workspaceId: string; mode: "code" | "design" },
): Promise<{
  ok: true;
  mode: "code" | "design";
  snapshot?: unknown;
}> {
  // Allow time for uncommitted Design initialization or legacy sparse checkout materialization.
  return (await workspaceOp(
    bridge,
    "workspace.setMode",
    { ...args, ...showsNothingParam(bridge, args.workspaceId) },
    60_000,
  )) as {
    ok: true;
    mode: "code" | "design";
    snapshot?: unknown;
  };
}

export interface WorkspaceArchiveArgs {
  workspaceId: string;
  keepBranch?: boolean;
  confirmedUnpushedHead?: string;
  confirmedSubmodules?: string[];
  confirmedLoss?: import("@zeros/protocol/remote-archive").ArchiveLoss;
  mergedPullRequest?: { number: number; head: string; branch?: string };
  stashUncommitted?: boolean;
}

export async function bridgeWorkspaceArchive(
  bridge: RuntimeClient,
  args: WorkspaceArchiveArgs,
): Promise<{
  archivedAt: number;
  stashRef: string | null;
  workspace?: Workspace;
  archiveScriptError?: string;
}> {
  // Archive scripts and worktree removal need the same lifecycle budget as creation.
  return (await workspaceOp(
    bridge,
    "workspace.archive",
    { ...args },
    60_000,
  )) as {
    archivedAt: number;
    stashRef: string | null;
    workspace?: Workspace;
    archiveScriptError?: string;
  };
}

export async function bridgeWorkspaceContinueOnNewBranch(
  bridge: RuntimeClient,
  args: { workspaceId: string; baseBranch?: string; mergedSha?: string },
): Promise<{ branch: string; conflicts?: string[]; startCommit?: string }> {
  // Allow the bounded remote fetch to settle; legacy engines omit the carried-edit conflicts.
  return (await workspaceOp(
    bridge,
    "workspace.continueOnNewBranch",
    { ...args },
    60_000,
  )) as { branch: string; conflicts?: string[]; startCommit?: string };
}

export async function bridgeWorkspaceRestore(
  bridge: RuntimeClient,
  args: { workspaceId: string },
): Promise<RestoreResult> {
  // Restore applies its checkpoint or legacy stash after recreating the checkout, so use the create budget.
  return (await workspaceOp(
    bridge,
    "workspace.restore",
    { ...args },
    60_000,
  )) as RestoreResult;
}

export async function bridgeWorkspaceRecover(
  bridge: RuntimeClient,
  args: { workspaceId: string },
): Promise<Awaited<ReturnType<typeof bridgeWorkspaceRestore>>> {
  return (await workspaceOp(
    bridge,
    "workspace.recover",
    { ...args },
    60_000,
  )) as Awaited<ReturnType<typeof bridgeWorkspaceRestore>>;
}

export async function bridgeWorkspaceRecoveryInfo(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<WorkspaceRecoveryInfo> {
  return (await workspaceOp(bridge, "workspace.recoveryInfo", {
    workspaceId,
  })) as WorkspaceRecoveryInfo;
}

export async function bridgeWorkspaceLocate(
  bridge: RuntimeClient,
  args: { workspaceId: string; path: string },
): Promise<Awaited<ReturnType<typeof bridgeWorkspaceRestore>>> {
  return (await workspaceOp(bridge, "workspace.locate", { ...args }, 60_000)) as
    Awaited<ReturnType<typeof bridgeWorkspaceRestore>>;
}

export async function bridgeWorkspaceDeleteSnapshot(
  bridge: RuntimeClient,
  args: { workspaceId: string; archiveSnapshot: string; archivedAt: number },
): Promise<Workspace> {
  return (await workspaceOp(
    bridge,
    "workspace.deleteSnapshot",
    { ...args },
    60_000,
  )) as Workspace;
}

export async function bridgeWorkspaceCreateFromBranch(
  bridge: RuntimeClient,
  args: {
    repoRoot: string;
    repoSlug?: string;
    organizationId: string | null;
    branchName: string;
    sourceTool?: DetectedTool;
    /** Attach an existing PR (opening a PR by its head branch). */
    prNumber?: number;
    prUrl?: string | null;
  },
): Promise<CreatedWorkspace> {
  // Use the create budget for remote-only refs so the engine's bounded fetch fails first.
  return (await workspaceOp(
    bridge,
    "workspace.createFromBranch",
    { ...args },
    60_000,
  )) as CreatedWorkspace;
}

export async function bridgeWorkspaceAdoptExisting(
  bridge: RuntimeClient,
  args: {
    repoRoot: string;
    worktreePath: string;
    branchName: string;
    repoSlug?: string;
    organizationId: string | null;
    sourceTool?: DetectedTool;
  },
): Promise<CreatedWorkspace> {
  return (await workspaceOp(bridge, "workspace.adoptExisting", {
    ...args,
  })) as CreatedWorkspace;
}

/** Synthetic trunk workspaces need repoRoot; statusOnly skips command resolution and log, whereas omitLog retains real hasCommand and state. */
export async function bridgeWorkspaceSetupInfo(
  bridge: RuntimeClient,
  args: {
    workspaceId: string;
    repoRoot?: string;
    statusOnly?: boolean;
    omitLog?: boolean;
  },
): Promise<WorkspaceSetupInfo> {
  return (await workspaceOp(bridge, "workspace.setupInfo", {
    ...args,
  })) as WorkspaceSetupInfo;
}

/** Synthetic trunk workspaces pass repoRoot because they have no engine workspace row. */
export async function bridgeWorkspaceRerunSetup(
  bridge: RuntimeClient,
  args: { workspaceId: string; repoRoot?: string; setupRestoreId?: string },
): Promise<{ ok: boolean; hasCommand: boolean }> {
  return (await workspaceOp(bridge, "workspace.rerunSetup", {
    ...args,
  })) as { ok: boolean; hasCommand: boolean };
}

/** Stop a live setup run — records "stopped", not "failed" (Setup tab). */
export async function bridgeWorkspaceStopSetup(
  bridge: RuntimeClient,
  args: { workspaceId: string; repoRoot?: string },
): Promise<{ ok: boolean }> {
  return (await workspaceOp(bridge, "workspace.stopSetup", {
    ...args,
  })) as { ok: boolean };
}

export interface RunActionStatusWire {
  state: "running" | "finished" | "failed" | "stopped";
  /** Backed by a live in-memory run (vs a durable last-run row). */
  live: boolean;
  oneShot: boolean;
  startedAt: number | null;
  endedAt: number | null;
}

/** Per-action run statuses (live + durable last-run), keyed by actionId. The
 *  caller passes the deterministic per-action session ids it computed
 *  (runSessionId); the trunk passes `repoRoot` like the setup ops. */
export async function bridgeWorkspaceRunInfo(
  bridge: RuntimeClient,
  args: { workspaceId: string; repoRoot?: string; sessionIds: string[] },
): Promise<{ actions: Record<string, RunActionStatusWire> }> {
  return (await workspaceOp(bridge, "workspace.runInfo", {
    ...args,
  })) as { actions: Record<string, RunActionStatusWire> };
}

/** Cancelled means Stop or archive won during env resolution; no PTY exists to open. */
export interface RunStartReply {
  confirmation?: string;
  ok: boolean;
  hasCommand: boolean;
  alreadyRunning: boolean;
  cancelled?: boolean;
}

/** The engine resolves actionId to its configured command; the client must not send command text. */
export async function bridgeWorkspaceStartRun(
  bridge: RuntimeClient,
  args: {
    workspaceId: string;
    confirmation?: string;
    repoRoot?: string;
    actionId: string;
    sessionId: string;
  },
): Promise<RunStartReply> {
  return (await workspaceOp(bridge, "workspace.startRun", {
    ...args,
  })) as RunStartReply;
}

/** Stop a live run action — records "stopped", not "failed". */
export async function bridgeWorkspaceStopRun(
  bridge: RuntimeClient,
  args: { workspaceId: string; sessionId: string },
): Promise<{ ok: boolean }> {
  return (await workspaceOp(bridge, "workspace.stopRun", {
    ...args,
  })) as { ok: boolean };
}

/** Replay buffered output when a fast exit removes the live mirror before the terminal mounts. */
export async function bridgeWorkspaceRunLog(
  bridge: RuntimeClient,
  args: { workspaceId?: string; sessionId: string },
): Promise<{ log: string; truncated: boolean }> {
  return (await workspaceOp(bridge, "workspace.runLog", {
    ...args,
  })) as { log: string; truncated: boolean };
}

/** Why the engine kept a workspace's branch name. */
export type ProposeBranchNameSkip =
  | "already-renamed"
  | "no-keywords"
  | "validation-failed"
  | "not-placeholder"
  | "published"
  | "taken";

/** Names a Local workspace's numbered, unpushed branch after its first prompt; the engine refuses any other branch. */
export async function bridgeWorkspaceProposeBranchName(
  bridge: RuntimeClient,
  args: { workspaceId: string; prompt: string },
): Promise<{ renamed: boolean; branch: string; reason?: ProposeBranchNameSkip }> {
  return (await workspaceOp(bridge, "workspace.proposeBranchName", {
    ...args,
  })) as { renamed: boolean; branch: string; reason?: ProposeBranchNameSkip };
}

export async function bridgeDetachStart(
  bridge: RuntimeClient,
  workspaceId: string,
): Promise<{ startedAt: number; checkpointSha: string; rootHead: string }> {
  return (await workspaceOp(bridge, "detach.start", { workspaceId })) as {
    startedAt: number;
    checkpointSha: string;
    rootHead: string;
  };
}

export async function bridgeDetachStop(
  bridge: RuntimeClient,
): Promise<{ stoppedAt: number; restoredHead: string }> {
  return (await workspaceOp(bridge, "detach.stop")) as {
    stoppedAt: number;
    restoredHead: string;
  };
}

export async function bridgeDetachStatus(bridge: RuntimeClient): Promise<{
  active: boolean;
  workspaceId?: string;
  startedAt?: number;
  checkpointSha?: string | null;
  heldByOtherPid?: number;
}> {
  return (await workspaceOp(bridge, "detach.status")) as {
    active: boolean;
    workspaceId?: string;
    startedAt?: number;
    checkpointSha?: string | null;
    heldByOtherPid?: number;
  };
}

// Resolve includes provenance; the engine masks secret-shaped environment values for remote clients.

export type SettingsLayer =
  | "user"
  | "managed"
  | "repo"
  | "repo-local"
  | "workspace-local";
export type SettingsDoc = Record<string, unknown>;

export interface ResolvedSettingsWire {
  effective: SettingsDoc;
  // Mirrors the engine's SettingsLayerName (engine/settings/schema.ts); unlike
  // SettingsLayer it includes `team` and `default`.
  sources: Record<
    string,
    | "default"
    | "user"
    | "team"
    | "repo"
    | "repo-local"
    | "workspace-local"
    | "managed"
  >;
  warnings: string[];
}

/** A This computer server's last connection check, as the engine keeps it; the cloud's lastCheck has the same shape. */
export interface McpStoredCheckWire {
  status: "connected" | "needs-auth" | "failed";
  toolCount?: number;
  failedStage?: "validation" | "transport" | "initialize" | "tools";
  /** ISO 8601. */
  checkedAt: string;
}

export interface SettingsReadWire {
  layer: SettingsLayer;
  /** The managed file's path; for the other layers, where in zeros.db the layer lives (not a file). */
  path: string;
  doc: SettingsDoc;
  exists: boolean;
  error?: string;
  /** The layer's file (its literal env values, settings without a screen and, without `mcpServersInLocalStore`, its MCP
   *  servers) could not be read, so `doc` lacks them; it holds everything else. */
  fileError?: string;
  /** The layer's MCP servers come from zeros.db, not its file: `doc` has them even with `fileError`. */
  mcpServersInLocalStore?: true;
  /** With `mcpServersInLocalStore`: when each server was added (ISO 8601), by lowercase name. */
  mcpServersAddedAt?: Record<string, string>;
  /** The tool each imported server came from, by lowercase name ("Cursor"). */
  mcpServersImportedFrom?: Record<string, string>;
  /** Each server's last connection check (zeros.db), by lowercase name, while its address and sign-in are unchanged. */
  mcpServersLastCheck?: Record<string, McpStoredCheckWire>;
  /** The logo chosen for each server (zeros.db), a small PNG data URL, by lowercase name; others are left out. */
  mcpServersLogo?: Record<string, string>;
  /** Raw TOML; layers kept in zeros.db no longer send it. Stays on desktop either way. */
  text?: string;
}

export interface SettingsWriteWire {
  layer: SettingsLayer;
  path: string;
  doc: SettingsDoc;
  warnings: string[];
}

export async function bridgeSettingsResolve(
  bridge: RuntimeClient,
  repoRoot?: string,
  /** When resolving a worktree's settings (per-workspace view): repo-local
   *  comes from this main checkout, workspace-local from `repoRoot`. */
  mainRepoRoot?: string,
  /** The organization a user-level view is for; the engine honours it only for its Local client. */
  ownerOrganizationId?: string,
): Promise<ResolvedSettingsWire> {
  return (await workspaceOp(bridge, "settings.resolve", {
    ...(repoRoot ? { repoRoot } : {}),
    ...(mainRepoRoot ? { mainRepoRoot } : {}),
    ...(ownerOrganizationId ? { ownerOrganizationId } : {}),
  })) as ResolvedSettingsWire;
}

export async function bridgeSettingsRead(
  bridge: RuntimeClient,
  layer: SettingsLayer,
  repoRoot?: string,
): Promise<SettingsReadWire> {
  return (await workspaceOp(bridge, "settings.read", {
    layer,
    ...(repoRoot ? { repoRoot } : {}),
  })) as SettingsReadWire;
}

/** Zero positive matches can flag a typo; null means the scan could not attribute matches. */
export interface FilesToCopyPatternWire {
  raw: string;
  pattern: string;
  negate: boolean;
  line: number;
  matchCount: number | null;
}

export interface FilesToCopyFileWire {
  path: string;
  bytes: number;
  /** False → untracked but NOT gitignored: it is still copied (the user named
   *  it), but it lands in the new workspace's Changes tab. */
  ignored: boolean;
}

/** One tick-box row: something git ignores here, whether or not the current
 *  patterns select it. Directory-collapsed, so `node_modules/` is ONE row. */
export interface FilesToCopyCandidateWire {
  path: string;
  isDir: boolean;
  /** `-1` for a directory — its size is deliberately not walked. */
  bytes: number;
}

export interface FilesToCopyPreviewWire {
  source: "worktreeinclude" | "file_include_globs" | "default";
  /** Resolved provenance may be team or default, not just a writable file layer. */
  sourceLayer?: SettingsLayer | "team" | "default";
  /** Absolute path of the repo's `.worktreeinclude`, when that source won. */
  sourcePath?: string;
  /** Its raw text, shown read-only instead of an empty editable box. */
  sourceText?: string;
  /** The folder files are copied FROM. */
  rootPath: string;
  patterns: FilesToCopyPatternWire[];
  files: FilesToCopyFileWire[];
  totalCount: number;
  /** Bytes across `files` only — a lower bound once `truncated`. */
  totalBytes: number;
  /** True when `files` was cut to the display cap; `totalCount` is the real
   *  number. */
  truncated: boolean;
  /** Matched but already tracked — `git worktree add` puts these in the
   *  workspace anyway, so copying is a no-op. */
  trackedMatches: string[];
  /** The tick-box universe: every ignored entry in the checkout, independent of
   *  the current patterns. Without it the pane could only ever show what is
   *  already selected, so nothing new would be discoverable. */
  candidates: FilesToCopyCandidateWire[];
  warnings: string[];
  /** An incomplete scan cannot confirm that zero files match. */
  complete: boolean;
}

/** An explicit empty patterns array previews a cleared draft rather than reusing saved patterns. */
export async function bridgeFilesToCopyPreview(
  bridge: RuntimeClient,
  repoRoot: string,
  opts: { mainRepoRoot?: string; patterns?: string[] } = {},
): Promise<FilesToCopyPreviewWire> {
  return (await workspaceOp(
    bridge,
    "filesToCopy.preview",
    {
      repoRoot,
      ...(opts.mainRepoRoot ? { mainRepoRoot: opts.mainRepoRoot } : {}),
      ...(opts.patterns ? { patterns: opts.patterns } : {}),
    },
    // The 15s engine scan budget excludes stats and serialization; renderer timeout must be longer.
    LOCAL_GIT_TIMEOUT_MS,
  )) as FilesToCopyPreviewWire;
}

/** One server discovered in another tool's native MCP config. Mirrors the
 *  engine McpServerRegistration union. */
export type DiscoveredMcpServerWire =
  | {
      name: string;
      transport: "stdio";
      command: string;
      cwd?: string;
      args?: string[];
      env?: Record<string, string>;
    }
  | {
      name: string;
      transport: "http" | "sse";
      url: string;
      headers?: Record<string, string>;
      oauth?: { clientId?: string; scopes?: string[]; requiresClientSecret?: boolean };
    };

export interface DiscoveredMcpSourceWire {
  source: string;
  label: string;
  path: string;
  exists: boolean;
  servers: DiscoveredMcpServerWire[];
  warning?: string;
}

/** Used in for This computer servers (D45, D85): per folder asked for, the servers for every repository that
 * are off there, by name. `available` is false while those servers still come from settings files. */
export interface McpUsedInWire {
  available: boolean;
  repositories: Array<{ repoRoot: string; off: string[] }>;
  /** Servers for every repository that new repositories don't use, by name. Engines before it send none. */
  newRepositoriesOff?: string[];
}

/** Local engine only: where This computer servers are off, for these repository folders. */
export async function bridgeMcpUsedIn(bridge: RuntimeClient, repoRoots: readonly string[]): Promise<McpUsedInWire> {
  const res = (await workspaceOp(bridge, "mcp.usedIn", { repoRoots: [...repoRoots] }, 10_000, true)) as Partial<McpUsedInWire> | null;
  return {
    available: res?.available === true,
    repositories: Array.isArray(res?.repositories) ? res.repositories : [],
    ...(Array.isArray(res?.newRepositoriesOff) ? { newRepositoriesOff: res.newRepositoriesOff.filter((name) => typeof name === "string") } : {}),
  };
}

/** Local engine only: turn a This computer server off (or on again) in these repositories only; or, with
 *  `newRepositories`, in repositories added later, keeping it in `repoRoots` (the folders shown as used). */
export async function bridgeMcpSetUsedIn(
  bridge: RuntimeClient,
  input: { name: string; repoRoots: readonly string[]; used: boolean } | { name: string; repoRoots: readonly string[]; newRepositories: boolean },
): Promise<void> {
  const choice = "newRepositories" in input ? { newRepositories: input.newRepositories } : { used: input.used };
  await workspaceOp(bridge, "mcp.setUsedIn", { name: input.name, repoRoots: [...input.repoRoots], ...choice }, 10_000, true);
}

/** Scanning home MCP configs is host-local: remote calls fail; a reply without sources reads as empty. */
export async function bridgeMcpScanNative(
  bridge: RuntimeClient,
  repoRoots: string[] = [],
): Promise<DiscoveredMcpSourceWire[]> {
  const res = (await workspaceOp(bridge, "mcp.scanNative", { repoRoots })) as {
    sources?: DiscoveredMcpSourceWire[];
  };
  return res.sources ?? [];
}

export interface ComposedMcpServerWire {
  name: string;
  transport: "stdio" | "http" | "sse";
  url?: string;
  command?: string;
  cwd?: string;
  args?: string[];
  source: string;
  /** Gateway-managed (oauth/header) vs directly injected (undefined). */
  auth?: "oauth" | "header";
  oauth_client_id?: string;
  oauth_scopes?: string[];
}

/** The host-local registry merges user and managed settings only; repo layers no longer supply MCP. */
export async function bridgeMcpResolveComposed(
  bridge: RuntimeClient,
): Promise<ComposedMcpServerWire[]> {
  const r = (await workspaceOp(bridge, "mcp.resolveComposed", {})) as {
    servers?: ComposedMcpServerWire[];
  };
  return r.servers ?? [];
}

export interface GatewayBackendStatusWire {
  name: string;
  url: string;
  state: "connected" | "needs-auth" | "error";
  toolCount: number;
  /** Pre-filter tool names are needed so users can re-enable excluded tools. */
  tools?: string[];
  /** Tools the server marks read-only (`readOnlyHint`); they follow the Read-only group. */
  readOnlyTools?: string[];
  detail?: string;
  /** Icons the server reported when it connected (`serverInfo.icons`). */
  icons?: McpServerIconWire[];
  /** With "needs-auth": a sign-in saved here stopped working ("expired"), or
   *  the server needs its own OAuth app ("client", D33). Older engines send none. */
  reason?: "expired" | "client";
}
/** A server-reported icon: an anonymous https URL or approved image data. */
export interface McpServerIconWire {
  src: string;
  theme?: "light" | "dark";
}
export interface McpGatewayStatusWire {
  running: boolean;
  /** Expose gateway failure so a backend needing OAuth cannot silently disappear. */
  error: string | null;
  servers: GatewayBackendStatusWire[];
  /** The loopback address a server's own OAuth app registers (D33); older engines send none. */
  callbackUrl?: string;
}

/** Per-backend gateway status (connected / needs-auth / error + tool count).
 * Host-local; returns a not-running result when unavailable. */
export async function bridgeMcpGatewayStatus(
  bridge: RuntimeClient,
  repoRoot?: string,
): Promise<McpGatewayStatusWire> {
  const r = (await workspaceOp(
    bridge,
    "mcp.gateway.status",
    { ...(repoRoot ? { repoRoot } : {}) },
    120_000,
  )) as Partial<McpGatewayStatusWire>;
  return {
    running: r.running ?? false,
    error: r.error ?? null,
    servers: r.servers ?? [],
    ...(typeof r.callbackUrl === "string" ? { callbackUrl: r.callbackUrl } : {}),
  };
}

/** One This computer server's latest start failure, with the output lines
 * before it, and the masked tail of output from a server the engine runs
 * itself (`log.path`: its file on this Mac). */
export interface McpServerLogWire {
  name: string;
  failure?: { at: string; detail: string; lines: string[] };
  log?: { path: string | null; lines: string[]; updatedAt: string };
}

/** This computer's MCP start failures and logs. Local-only: a paired or cloud
 *  client is refused. */
export async function bridgeMcpServerLogs(bridge: RuntimeClient): Promise<McpServerLogWire[]> {
  const r = (await workspaceOp(bridge, "mcp.serverLogs", {})) as { servers?: McpServerLogWire[] };
  return Array.isArray(r.servers) ? r.servers : [];
}

/** U11: one Myself or organization server's output kept by a cloud
 *  workspace's worker, from the asking person's own runs. Connected
 *  workspaces only: reading logs never wakes a machine. */
export async function bridgeMcpServerOutput(
  bridge: RuntimeClient,
  args: { workspaceId: string; serverId: string },
): Promise<McpServerOutput> {
  return mcpServerOutputSchema.parse(await workspaceOp(bridge, MCP_SERVER_OUTPUT_OP, args, 10_000, true));
}

/** How a Myself or organization server runs on this Mac, in an
 * organization-owned Local workspace's gateway (U1), by its control-plane id. */
export interface McpOrganizationStatusWire {
  organizationId: string;
  id: string;
  state: "connected" | "needs-auth" | "error";
  toolCount: number;
  detail?: string;
  reason?: "expired" | "client";
}

/** This Mac's runtime state of Zeros servers. Local-only: a paired or cloud
 *  client, and an engine without the op, read none. */
export async function bridgeMcpOrganizationStatus(bridge: RuntimeClient): Promise<McpOrganizationStatusWire[]> {
  const r = (await workspaceOp(bridge, "mcp.organizationStatus", {})) as { servers?: unknown };
  if (!Array.isArray(r.servers)) return [];
  return r.servers.filter((entry): entry is McpOrganizationStatusWire => !!entry && typeof entry === "object"
    && typeof (entry as McpOrganizationStatusWire).organizationId === "string" && typeof (entry as McpOrganizationStatusWire).id === "string"
    && ["connected", "needs-auth", "error"].includes((entry as McpOrganizationStatusWire).state));
}

/** Start the interactive OAuth sign-in for a gateway backend (opens the system
 *  browser). */
export async function bridgeMcpGatewayAuthorize(
  bridge: RuntimeClient,
  server: string,
  repoRoot?: string,
  /** One of a This computer server's accounts; none signs in the one the server runs with. */
  accountId?: string,
): Promise<GatewayBackendStatusWire> {
  const r = (await workspaceOp(bridge, "mcp.gateway.authorize", {
    server, ...(repoRoot ? { repoRoot } : {}), ...(accountId ? { accountId } : {}),
  }, 330_000)) as {
    status: GatewayBackendStatusWire;
  };
  return r.status;
}

/** Forget a gateway backend's tokens (Disconnect → back to needs-auth). */
export async function bridgeMcpGatewayDisconnect(
  bridge: RuntimeClient,
  server: string,
  repoRoot?: string,
): Promise<void> {
  await workspaceOp(bridge, "mcp.gateway.disconnect", { server, ...(repoRoot ? { repoRoot } : {}) });
}

export async function bridgeMcpGatewayCancelAuth(bridge: RuntimeClient, server: string, repoRoot?: string): Promise<void> {
  await workspaceOp(bridge, "mcp.gateway.cancelAuth", { server, ...(repoRoot ? { repoRoot } : {}) });
}
export async function bridgeMcpGatewayReconnect(bridge: RuntimeClient, repoRoot?: string): Promise<void> {
  await workspaceOp(bridge, "mcp.gateway.reconnect", { ...(repoRoot ? { repoRoot } : {}) }, 120_000);
}
export async function bridgeMcpGatewaySetOAuthSecret(bridge: RuntimeClient, url: string, clientId: string, value: string): Promise<void> {
  await workspaceOp(bridge, "mcp.gateway.setOAuthSecret", { url, clientId, value });
}
export async function bridgeMcpValidateWorkingDirectory(bridge: RuntimeClient, directory: string, workspace?: string): Promise<void> {
  await workspaceOp(bridge, "mcp.validateWorkingDirectory", { directory, ...(workspace ? { workspace } : {}) });
}

/** The auth-header secret crosses the authenticated bridge once and stays in the engine vault, never renderer storage or TOML. */
export async function bridgeMcpGatewaySetHeaderSecret(
  bridge: RuntimeClient,
  url: string,
  headerName: string,
  value: string,
): Promise<void> {
  await workspaceOp(bridge, "mcp.gateway.setHeaderSecret", {
    url,
    headerName,
    value,
  });
}

/** Headless authorization returns the URL without opening a browser. */
export async function bridgeMcpGatewayBeginAuth(
  bridge: RuntimeClient,
  server: string,
  repoRoot?: string,
  accountId?: string,
): Promise<string> {
  const r = (await workspaceOp(bridge, "mcp.gateway.beginAuth", {
    server, ...(repoRoot ? { repoRoot } : {}), ...(accountId ? { accountId } : {}),
  }, 60_000)) as {
    authorizationUrl?: string;
  };
  if (!r.authorizationUrl) throw new Error("no authorization URL returned");
  return r.authorizationUrl;
}

/** Headless completion accepts the code or full redirect URL. */
export async function bridgeMcpGatewayCompleteAuth(
  bridge: RuntimeClient,
  server: string,
  code: string,
  repoRoot?: string,
): Promise<GatewayBackendStatusWire> {
  const r = (await workspaceOp(bridge, "mcp.gateway.completeAuth", {
    server, ...(repoRoot ? { repoRoot } : {}),
    code,
  }, 120_000)) as {
    status: GatewayBackendStatusWire;
  };
  return r.status;
}

/** Patch one layer file. Table values deep-merge per key; scalars/arrays
 *  replace; a `null` leaf DELETES that key (falling back to weaker layers). */
export async function bridgeSettingsWrite(
  bridge: RuntimeClient,
  layer: Exclude<SettingsLayer, "managed">,
  patch: SettingsDoc,
  repoRoot?: string,
): Promise<SettingsWriteWire> {
  return (await workspaceOp(bridge, "settings.write", {
    layer,
    patch,
    ...(repoRoot ? { repoRoot } : {}),
  })) as SettingsWriteWire;
}

/** Validate a whole layer written as TOML and store it in place of the old one; desktop only. */
export async function bridgeSettingsWriteRaw(
  bridge: RuntimeClient,
  layer: Exclude<SettingsLayer, "managed">,
  text: string,
  repoRoot?: string,
): Promise<SettingsWriteWire> {
  return (await workspaceOp(bridge, "settings.writeRaw", {
    layer,
    text,
    ...(repoRoot ? { repoRoot } : {}),
  })) as SettingsWriteWire;
}

/** A notice about this Mac's own settings files (engine/settings/notices.ts). Never carries a value. */
export interface SettingsNoticeWire {
  id: string;
  kind: "change-not-applied" | "mcp-keys-moved" | "mcp-servers-moved" | "mcp-worktree-choices" | "mcp-server-removed";
  /** The settings file; for mcp-worktree-choices and mcp-server-removed, the repository's main checkout. */
  file: string;
  fileLabel: string;
  setting?: string;
  more?: number;
  /** mcp-servers-moved: how many servers moved to This computer. */
  count?: number;
  /** mcp-worktree-choices: servers whose worktree-only choice now applies to the repository. */
  servers?: string[];
  /** mcp-server-removed: the removed server, its name, and the free name Undo restores it under. */
  serverId?: string;
  server?: string;
  restoreAs?: string;
}

/** Local engine only: notices no window has shown yet. */
export async function bridgeSettingsNotices(bridge: RuntimeClient): Promise<SettingsNoticeWire[]> {
  const result = (await workspaceOp(bridge, "settings.notices.list", {}, 10_000, true)) as { notices?: unknown };
  return Array.isArray(result?.notices) ? (result.notices as SettingsNoticeWire[]) : [];
}

export async function bridgeSettingsNoticeShown(bridge: RuntimeClient, id: string): Promise<void> {
  await workspaceOp(bridge, "settings.notices.shown", { id }, 10_000, true);
}

/** "Use Zeros’ change": the engine applies the change it set aside for this notice. */
export async function bridgeSettingsNoticeApply(bridge: RuntimeClient, id: string): Promise<void> {
  await workspaceOp(bridge, "settings.notices.apply", { id }, 20_000, true);
}

export interface SettingsMigrateLegacyResult {
  migratedRepos: string[];
  migratedProviders: string[];
  warnings: string[];
}

/** The Local migration merges beneath existing file values, so a rerun cannot overwrite choices. */
export async function bridgeSettingsMigrateLegacy(
  bridge: RuntimeClient,
  input: {
    repos?: Array<{ repoRoot: string; settings: Record<string, unknown> }>;
    providers?: Record<string, Record<string, unknown>>;
  },
): Promise<SettingsMigrateLegacyResult> {
  return (await workspaceOp(
    bridge,
    "settings.migrateLegacy",
    input,
    20_000,
  )) as SettingsMigrateLegacyResult;
}
