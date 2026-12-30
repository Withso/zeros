import { getWorkspaceMeta, SETUP_RESTORE_KEY } from "../git/state";
import { resolveRepositorySetupCommand } from "../git/setup-hooks";
import type { PendingSetup } from "../git/setup-runner";
import { handleDrive } from "../drive/window";
import { driveFolders } from "../drive/folders";
import { TranscriptPage, readRowPart } from "./transcript-page";
import { saveLocalChats, type LocalTranscriptWriter } from "./local-chat-binding";
import { ChatErasures } from "./chat-erasure";
import {
  deleteChatIfUnused, deleteRepositoryReviewComments, hideChatsForErasure, isRepositoryFolder, repositoryChats, repositoryFolders,
  workspaceChats, type ChatErasure,
} from "../db/chat-deletion";
import type { McpServerLogEntry } from "../agents/gateway/server-logs";
import type { OrganizationMcpStatus } from "../agents/gateway/organization-runtime";
import type { AutoFix } from "../git/auto-fix";
import type { WorkspacePullRequest } from "../git/pull-request-watch";
import { readBlobImage } from "../git/blob-image";
import { codexProviderCommand, type CodexProviderCommand, type ProviderResult } from "@zeros/protocol/codex-providers";
import { exclusiveWorkspaceRuns } from "../settings/repo-scripts";
import { workspaceBaseRefresh } from "../git/workspace-base-refresh";
import type { WorkspaceCleanupMode } from "../git/types";
import { mcpSaveInputSchema, mcpDeleteInputSchema, type McpSettingsCommit, type McpSettingsSerialize } from "../settings/mcp-configuration";
import { assertPatchLeavesMcpServers, assertRawMcpServersUnchanged, changeStoredMcpAccount, mcpAccountSignIn, deleteMcpServer, listStoredMcpAccounts, listStoredMcpUsedIn, mcpAccountInputSchema, mcpAccountsInputSchema, mcpMoveToCloudInputSchema, mcpRestoreInputSchema, mcpSetLogoInputSchema, mcpSetUsedInInputSchema, mcpUsedInInputSchema, moveStoredMcpServerToCloud, restoreStoredMcpServer, saveMcpServer, setStoredMcpLogo, setStoredMcpUsedIn, withStoredMcpServers, type McpLocalStoreDeps } from "../settings/mcp-local-saves";
import { designDirectoryEntry } from "../design/metadata";
import { isCodeReviewOperation } from "@zeros/protocol/code-review";
import { handleCodeReviewRoute } from "../code-review/routes";
import { CodeReviewError } from "../code-review/errors";
import type { CodeReviewAgentScope } from "../agents/code-review-tools";
import { assertDesignCheckoutReadable, readDesignCheckoutStatus } from "../design/checkout-status";
import { DesignCatalogReader, DesignCatalogError, type DesignCatalogAdmission } from "../design/catalog";
import { DesignPreviewJobs } from "../design/preview-jobs";
import { inspectDesignCatalog, readDesignCatalogMetadata } from "../design/catalog-storage";
import type { DesignCatalogRead, DesignCatalogOwner, DesignPageHashes } from "@zeros/protocol/design-catalog";
import {
  reqStr,
  reqNum,
  optStr,
  optNum,
  optBool,
  optStrArr,
  type Params,
} from "./params";
import {
  handleDesignWorkspaceRoute,
  isDesignWorkspaceRoute,
  type DesignWorkspaceRouteHost,
  type DesignReadWorkspace,
} from "../design/routes";
import { designRendererNegotiatedAll, designReplyCarriesFrames, designReplyForOlderRenderer, takeDesignNegotiation } from "../design/options-shows-compat";
import {
  MAX_DESIGN_HISTORY_WORKSPACES,
  pruneWorkspaceDesignHistory,
  pruneWorkspaceDesignFrameHistory,
  renameWorkspaceDesignHistory,
  type DesignDirectoryRename,
  type WorkspaceDesignHistoryEntry,
  type WorkspaceDesignHistoryState,
} from "../design/workspace-history";
import { validateMcpWorkingDirectory } from "../agents/mcp-working-directory";
import { ackMcpChatNoticesOp, listMcpChatNotices, mcpChatNoticesRetrySchema, retryMcpChatServer, type McpRetryGateway } from "../agents/mcp-chat-notices";
import {
  changesHistorySchema,
  turnHistoryCursorSchema,
} from "@zeros/protocol/changes-history";
import { historyDiff, listHistoryCommitLinks, listHistoryTurns } from "../git/history-diff";
import { skippedIdentities, resetCount, resettableSpan, isTurnCommitSha, TURN_COMMIT_LOOKUP_LIMIT } from "@zeros/protocol/turns";
import {
  getPrInlineReview,
  getPrReviewDiff,
  postPrLineComment,
  replyPrReviewThread,
  setPrReviewThreadResolved,
  approvePr,
} from "../git/github";
import {
  prLineCommentSchema,
  prThreadReplySchema,
  prThreadResolveSchema,
  prApproveSchema,
} from "@zeros/protocol/github-review";
import { GithubIssueNumberSchema, GithubIssueSearchSchema } from "@zeros/protocol/github-issues";

import {
  sessionToolQuerySchema,
  SCOPED_SESSION_INVENTORY_OP,
  COUNTED_SESSION_INVENTORY_OP,
  LABELED_SESSION_INVENTORY_OP,
  REPOSITORY_SESSION_INVENTORY_OP,
  countedSessionToolInventory,
  labeledSessionToolInventory,
  legacySessionToolInventory,
  scopedSessionToolInventory,
  sessionToolAuthSchema,
  type SessionToolsSnapshot,
  type SessionToolsInventorySnapshot,
} from "@zeros/protocol/agent-extensions";

import { listWorkspaceFilesWithDesign } from "../design/file-listing";
import { parseDesignManifest } from "../design/manifest";

import {
  readDesignProtocolResource as readDesignResource,
  type DesignProtocolResource,
} from "../design/protocol-resource";
// ──────────────────────────────────────────────────────────
// WorkspaceService — the Remote Workspace API over the bridge
// ──────────────────────────────────────────────────────────
//
// A blind byte-forwarder gets a remote client to the engine; this gets it
// a *workspace*. It exposes Files (tree/read), Git read (status/diff/log/
// branches), and the full Git write surface (stage/commit/push/…) as a
// single RPC: { op, params } → result. Every op is a thin pass-through to
// the already-tested engine git module (apps/desktop/src/engine/git) — no logic is
// re-implemented here.
//
// Security: git ops are keyed by `workspaceId` (resolved server-side via
// the engine state DB). File ops need a `cwd`, which we resolve from the
// workspaceId server-side — a remote client never supplies a raw host
// path, so it can't escape a workspace. Writes are gated by the host
// (see authorizeRemoteWrite in ZerosEngine — the remote-restriction list).
//
// Design screenshots remain bounded renderer/engine-memory state. Explicit
// exports are handed directly to the desktop save surface.
// ──────────────────────────────────────────────────────────

import {
  extensionQuerySchema,
  saveZerosSkillSchema,
  removeZerosSkillSchema,
  setZerosSkillEnabledSchema,
  renameZerosSkillSchema,
  setZerosSkillUsedInSchema,
  type ExtensionInventory,
  type ExtensionQuery,
} from "@zeros/protocol/agent-extensions";
import { nativeExtensionInventory } from "../agents/native-extensions";
import { collectExtensionInventory } from "../agents/extension-inventory";
import { readCursorCommitCredit, writeCursorCommitCredit } from "../agents/adapters/cursor-sdk/commit-credit";
import { syncPersonalPreferences } from "../settings/preferences";
import { settingsStoreRevision } from "../settings/store";
import { applySettingsNoticeChange, listSettingsNotices, markSettingsNoticeShown, SettingsNoticeError } from "../settings/notices";
import { syncAgentPreferences } from "../settings/agent-preferences";
import {
  designDirectoryFromSettings,
  designDocumentMetadataPath,
  isDesignMetadataRepoPath,
  registeredDesignDirectories,
  rememberDesignDirectories,
  DESIGN_METADATA_PROTECTED_PATHS,
} from "../design/metadata";
import {
  effectiveZerosSkills,
  saveZerosSkill,
  removeZerosSkill,
  setZerosSkillEnabled,
  renameZerosSkill,
  setBuiltinZerosSkillEnabled,
  setZerosSkillUsedIn,
} from "../agents/zeros-skills";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { parse as parseToml } from "smol-toml";
import {
  GitError,
  blame,
  changeTargetBranch,
  checkoutBranch,
  commit,
  continueOnNewBranch,
  createBranchFrom,
  checkRepoNameAvailable,
  changeCounts,
  changeLineCounts,
  listGithubOwners,
  publishRepoToGithub,
  initRepoInPlace,
  diff,
  fetch,
  getAuthStatus,
  getPrChecks,
  getCheckRunAnnotations,
  getCheckRunLog,
  rerunFailedPrChecks,
  setPrAutoMerge,
  getPrCommits,
  getPrReviews,
  getRepositoryOwnerAvatar,
  getWorkspaceRepoAccess,
  createWorkspace,
  checkWorkspaceFork,
  forkWorkspace,
  prepareWorkspaceCreate,
  enterDesignMode,
  exitDesignMode,
  getWorkspace,
  getWorkspaceLifecycleStatus,
  getWorkspaceById,
  updateWorkspace,
  refreshWorktreeSeed,
  whenSeedingSettled,
  workspaceOwnsManagedCheckout,
  resolveSetupCommand,
  listBranches,
  listRemoteBranches,
  listWorkspaceFiles,
  listIgnoredEntries,
  listWorkspaces,
  listRemoteRestrictedWorkspaceIds,
  reassignLocalWorkspaceOrganization,
  getWorkingDirectories,
  setWorkingDirectories,
  setWorkspaceRemoteRestricted,
  setWorkspaceStatus,
  setSyntheticGitWorkspaceResolver,
  log,
  pull,
  discardFiles,
  push,
  rebase,
  renameBranch,
  showCommit,
  stagePaths,
  stashPop,
  stashSave,
  status,
  stampChangeState,
  hasWorkspaceChanges,
  syncWorkspacePr,
  readOriginUrl,
  unstagePaths,
  changeRequestToLegacyPr,
  githubForgeAdapter,
  type Workspace,
  type WorkspaceMode,
  type WorkspaceStatus,
  type DiffMode,
  type SetupInfo,
  type SetupTarget,
  type CreateWorkspaceInput,
  type WorkspaceForkRequest,
} from "../git";
import { resolveRepoScript, resolveRunActions } from "../settings/repo-scripts";
import { isRunSessionId, runActionOneShot } from "@zeros/protocol/run-actions";

import { sameProviderBinding } from "@zeros/protocol/identities";

import type {
  RunActionStatus,
  RunStartArgs,
  RunStartResult,
} from "../run/run-manager";
import type { RepoTaskBoundaryFactory } from "../agents/containment/types";
// The remaining database-touching Git, workspace, and pull-request operations the
// desktop drove via in-process Electron IPC, now exposed on the bridge so the
// engine is the sole zeros.db writer. Thin pass-throughs, same as above — the
// DB-touching handlers were removed from apps/desktop/electron/ipc/commands/git.ts (the file
// remains, now DB-free) and their marshalling moved here.
import {
  reset,
  restoreFrom,
  clean,
  merge,
  cherryPick,
  revert,
  continueOperation,
  abortOperation,
  listStashes,
  applyStash,
  dropStash,
  deleteBranch,
  stageHunk,
  unstageHunk,
  discardHunk,
  inspectApplyPatchPaths,
  createTag,
  listTags,
  deleteTag,
  listAllBranches,
  repoBranchCatalog,
  archiveWorkspace,
  restoreWorkspace,
  deleteWorkspace,
  adoptExistingWorktree,
  createWorkspaceFromBranch,
  getCreateWorkspaceFromBranchStatus,
  proposeBranchRename,
  getIssue,
  listIssues,
  listPrs,
  listRepositoryBranches,
  listUserRepositories,
  parseGitHubRemote,
  detachStart,
  detachStop,
  detachStatus,
  previewFilesToCopy,
  type ResetMode,
  type DetectedTool,
} from "../git";
import {
  checkWorkspaceArchive,
  deleteWorkspaceSnapshot,
  recoverMissingWorkspace,
  getWorkspaceRecoveryInfo,
  reconnectRepository,
  workspacePathIsAbsent,
  locateWorkspaceFolder,
  reconcileReaddedRepoWorkspaces,
  repositoryRemovalWorkspaces,
  verifyRemovalOwner,
} from "../git/worktree";
import { ArchiveLossSchema } from "@zeros/protocol/remote-archive";
import { removalChangeCount } from "../git/diff";
import { readWorkspaceFile, isSensitiveRepoPath } from "../files/read-file";
import { readWorkspaceMediaRange } from "../files/file-media";
import { searchFiles } from "../files/file-search";
import { writeWorkspaceFile } from "../files/write-file";
import { encodedSave } from "@zeros/protocol/text-encoding";
import { transferContextAttachment } from "../files/attachment-transfer";
import {
  externalizeLegacyMessageImages,
  payloadNeedsLegacyImageMigration,
} from "../files/legacy-attachment-migration";
import { ensureContextGraph, listContextGraph } from "../files/context-graph";
import {
  opSettingsMigrateLegacy,
  opSettingsPreviewWrite,
  opSettingsRead,
  opSettingsResolve,
  opSettingsResolveWithOverride,
  opSettingsWrite,
  opSettingsWriteRaw,
  projectResolvedSettingsForClient,
  READABLE_LAYERS,
  redactDocForRemote,
  redactResolvedForRemote,
  secretEnvNamesInPatch,
  SettingsOpError,
  WRITABLE_LAYERS,
  type MigrateLegacyInput,
  type ReadableLayer,
  type WritableLayer,
} from "../settings/ops";
import { getTeamContextMeta, setTeamContext } from "../settings/team-context";
import {
  personalRepoRoot,
  personalWorkspaceRoot,
} from "../settings/personal-repo";
import { forgetWorkspaceDesignApi } from "../design/design-api";
import { designPagesMigrationGeneration } from "../design/pages-migration";
import {
  designDirectoryNameFor,
  DESIGN_CANVAS_FILE,
  readDesignWorkspaceSnapshot,
  readDesignNavigationSnapshot,
  readDesignMutationSnapshot,
  type DesignWorkspaceSnapshot,
} from "../design/document";
import {
  discoverDesignDirectories,
  openableDesignDirectories,
  resolveDesignDirectoryPointerState,
  validateDesignDirectoryPointerTarget,
} from "../design/directory";
import {
  activeDesignDirectoryNameFor,
  DEFAULT_DESIGN_DIRECTORY_NAME,
  forgetDesignDirectoryName,
  primeDesignDirectoryName,
  withDesignDirectoryNameLease,
} from "../design/directory-registry";
import { stickyRecognizedDesignDirectories } from "../design/recognition-store";
import { DesignAgentService } from "../design/agent-service";
import { designSnapshotReadEpoch, fenceDesignSnapshotReads } from "../design/snapshot-epoch";
import { noteDesignSnapshotDirectory } from "../design/change-poller";
import { readDirectoryDesignLayout } from "../design/metadata";
import { designRegistrationsAtGitRef } from "../design/metadata-git";
import { repoPathOverlapsDesignRoot as sharedRepoPathOverlapsDesignRoot } from "../design/path-authority";
import { withDesignWorkspaceMutation } from "../design/document-write-lock";
import { initializeWorkspaceDesign } from "../git/design-mode";
import { fetchLfsFiles, lfsFileState } from "../git/lfs-files";
import { withWorkspaceGitMutation } from "../git/mutation-lock";
import { reconcileGithubRepository } from "../git/github-repository";
import { answerGithubHttpsOffer } from "../git/github-https-fallback";
import { parseWorkspaceDisplayName } from "@zeros/protocol/workspace-display-name";
import { FILE_SEARCH_ENDED_CODE, FileSearchParamsSchema } from "@zeros/protocol/file-search";
import { FileSearches } from "@zeros/protocol/file-search-pages";
import { unfenceDesignDirectory } from "../design/workspace-lock";

import { forgetDesignScreenshots } from "../design/screenshots";
import { forgetDesignSelection } from "../design/selection";
import { scanNativeMcpConfigs } from "../agents/mcp-scan";
import { resolveMcpServers } from "../agents/mcp-registry";
import { releaseZerosBrowserConversation } from "../browser/browser-tool-client";
import {
  releaseZerosComputerUse,
  releaseZerosDeviceUse,
} from "../agent-control/control-service-client";
import type { ComputerUseOwner } from "@zeros/protocol/computer-use-tools";
import type { McpGateway } from "../agents/gateway/server";
import {
  listProjects,
  projectForRoot,
  upsertRepoByRoot,
  removeRepoByRoot,
  renameRepoByRoot,
  bulkUpsertRepos,
  isKnownRepoRoot,
  isRemovedRepoRoot,
  listKnownRepoRoots,
} from "../db/projects";
import {
  listChats,
  listChatsSince,
  withChatLineage,
  summariesForFolder,
  chatTitleSeeds,
  getChat,
  setChatComposerMode,
  wasChatDeleted,
  getChatLocation,
  upsertChat,
  deleteChat,
  bulkUpsertChats,
  clearChatProviderIdentity,
  coerceChatRow,
  setChatWorkspaceResolver,
  type ChatRow,
} from "../db/chats";
import { insertLocalLink } from "../db/local-orchestration";
import { openZerosDb } from "../db";
import { getConversationContext, resetConversationContext } from "../db/conversation-context";
import { headRev, tombstonesSince } from "../db/sync";
import {
  WINDOW_MAX_ROWS,
  windowChatMessagesPage,
  windowOlderChatMessages,
  previousMessageHeader,
  windowToolMessage,
  listChatPromptIndex,
  upsertChatMessagesBulk,
  searchChats,
  searchMessages,
  clearChatMessages,
  truncateChatMessagesFrom,
  getChatMessagesFrom,
  listChatMessagesAfterOrd,
  maxChatMessageOrd,
  reinsertChatMessages,
  listChatMessagesSince,
  CHAT_MESSAGE_DELTA_CAP,
} from "../db/messages";
import {
  listTurnsForChat,
  getTurn,
  deleteTurnsFrom,
  deleteTurnsForChat,
  getRawTurnsFrom,
  toTurnRow,
  reinsertTurns,
} from "../db/turns";
import {
  saveResetUndo,
  getResetUndo,
  deleteResetUndo,
  pruneResetUndo,
} from "../db/reset-undo";
import {
  turnPatch,
  applyTurnSpanReset,
  undoTurnReset,
  deleteSnapshotRefs,
  deleteAllChatSnapshotRefs,
} from "../git/turns-git";

/** How many reset-undo records to retain per chat (lock-step with the pre-reset
 *  snapshot cap RESET_SNAPSHOT_KEEP). */
const RESET_UNDO_KEEP = 5;

/** Serializes a change of a chat with the start and end of its agent; `retire` stops the one that runs. */
type ConversationBarrier = <T>(chatId: string, apply: (retire: () => Promise<void>) => Promise<T>) => Promise<T>;

/** Sentinel id for the project's primary checkout (the engine root). */
export const LOCAL_MAIN_WORKSPACE_ID = "local-main";

// ── Remote secret boundary helpers ──────────────────────────
// Shared by git.status / git.diff / git.show so the secret filtering stays
// identical across them. All fail CLOSED.

/** Drop entries whose path (or rename oldPath) is a secret/credential file. */
function filterSecretFiles<T extends { path: string; oldPath?: string }>(
  files: T[],
): T[] {
  return files.filter(
    (f) =>
      !isSensitiveRepoPath(f.path) &&
      !(f.oldPath && isSensitiveRepoPath(f.oldPath)),
  );
}

/** Drop diff hunks whose path is unparseable (empty) or sensitive on either
 *  side (the a-side catches a rename FROM a secret / a mis-split header). */
function filterSecretHunks<
  T extends { filePath: string; oldFilePath?: string },
>(hunks: T[]): T[] {
  return hunks.filter(
    (h) =>
      !!h.filePath &&
      !isSensitiveRepoPath(h.filePath) &&
      !(h.oldFilePath && isSensitiveRepoPath(h.oldFilePath)),
  );
}

/** Drop sensitive per-file sections from a raw multi-file unified diff. Splits
 *  on each `diff --git` header and parses the a/…b/ paths with the SAME regex
 *  the engine diff parser uses; a section whose header is unparseable/quoted or
 *  sensitive on EITHER side is dropped (fails closed — never leaks). */
function filterSecretPatch(patch: string): string {
  return patch
    .split(/(?=^diff --git )/m)
    .filter((s) => s.startsWith("diff --git"))
    .filter((section) => {
      const m = section.split("\n", 1)[0].match(/^diff --git a\/(.+) b\/(.+)$/);
      const oldFilePath = m ? m[1] : "";
      const filePath = m ? m[2] : "";
      return (
        !!filePath &&
        !isSensitiveRepoPath(filePath) &&
        !isSensitiveRepoPath(oldFilePath)
      );
    })
    .join("");
}

/** Ops that mutate the repo — gated by the remote-restriction list for remote
 *  clients (a paired device is a trusted operator; no per-op host prompt). */
// ── Host directory browse (folder picker) ─────────────────
// Lets a remote client browse the host filesystem to pick a folder to open as a
// project (the engine filesystem is the source of truth). Read-only, immediate child
// directories only. Dotfolders are hidden for a cleaner picker.

interface DirEntry {
  name: string;
  path: string;
}
interface DirListing {
  path: string;
  parent: string | null;
  entries: DirEntry[];
}

function listHostDirectories(raw?: string, remote = false): DirListing {
  const home = os.homedir();
  const base = raw && raw.trim() ? raw.trim() : home;
  let dir = base;
  try {
    dir = fs.realpathSync(base);
  } catch {
    dir = home; // non-existent / unreadable → don't strand the picker
  }
  // Security: for a remote client, confine browsing to the home-directory
  // subtree — a paired device can pick a project under ~ but can NOT enumerate /,
  // /etc, /System, /Users (other accounts), etc. The LOCAL desktop is the trusted
  // operator on its own machine and browses anywhere (native-picker parity).
  let realHome = home;
  try {
    realHome = fs.realpathSync(home);
  } catch {
    /* keep home */
  }
  if (remote && dir !== realHome && !dir.startsWith(realHome + nodePath.sep)) {
    dir = realHome;
  }
  let entries: DirEntry[] = [];
  try {
    entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => {
        if (e.name.startsWith(".")) return false; // hide dotfolders
        try {
          // e.isDirectory() is false for a symlinked dir — stat to include those.
          return (
            e.isDirectory() ||
            fs.statSync(nodePath.join(dir, e.name)).isDirectory()
          );
        } catch {
          return false;
        }
      })
      .map((e) => ({ name: e.name, path: nodePath.join(dir, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    entries = []; // permission denied / not a directory
  }
  // For a remote client, never expose a parent above the home directory; locally
  // the picker can walk up to the filesystem root like a native dialog.
  const parent = remote && dir === realHome ? null : nodePath.dirname(dir);
  return { path: dir, parent, entries };
}

/** SECURITY: a REMOTE (remote) client may only register repositories under the
 *  owner's home subtree; the same clamp as `fs.listDir` applies to remote
 *  browsing. Without this, `project.upsert` / `project.bulkUpsert` could seed an
 *  arbitrary host path into the `repos` table, which then satisfies
 *  `isKnownRepoRoot()` and lets a remote `workspace.create` build a worktree
 *  outside the home directory, silently defeating the picker clamp (no host prompt, since
 *  `requestWriteApproval` only gates on a restricted `workspaceId`, which these
 *  ops don't carry). The LOCAL desktop is the trusted operator on its own
 *  machine and may register any path. Resolves symlinks (and collapses `..` for
 *  a not-yet-existing path) so neither can escape the home subtree. */
function assertRemoteRepoRootAllowed(repoRoot: string, remote: boolean): void {
  if (!remote) return;
  let realHome = os.homedir();
  try {
    realHome = fs.realpathSync(realHome);
  } catch {
    /* keep raw home */
  }
  let real: string;
  try {
    real = fs.realpathSync(repoRoot);
  } catch {
    real = nodePath.resolve(repoRoot);
  }
  if (real !== realHome && !real.startsWith(realHome + nodePath.sep)) {
    throw new GitError({
      code: "REMOTE_PATH_DENIED",
      message:
        "Remote devices may only register repositories under your home directory.",
    });
  }
}

const WRITE_OPS = new Set<string>([
  "mcp.saveServer",
  "mcp.deleteServer",
  "mcp.restoreServer",
  "mcp.setUsedIn",
  "mcp.setLogo",
  "codeReview.create",
  "codeReview.reply",
  "codeReview.setResolved",
  "codeReview.deleteComment",
  "codeReview.editComment",
  // Workspace lifecycle — create a worktree (remote == local for trusted devices).
  "workspace.create",
  "workspace.setStatus",
  "git.stage",
  "git.unstage",
  "git.discard",
  "git.clean",
  "git.commit",
  "git.push",
  "git.pull",
  "git.rebase",
  "git.fetch",
  "git.stashSave",
  "git.stashPop",
  "git.checkoutBranch",
  "git.createBranch",
  "git.renameBranch",
  "git.changeTarget",
  // Turn reset mutates the work tree (per-path restore / 3-way merge) +
  // truncates the chat's transcript — restriction-gated for remote clients.
  "turns.reset",
  "turns.undoReset",
  // GitHub PR mutations — restriction-gated for remote clients (trusted device; no per-op prompt). Auth-credential
  // mutations (sign-in / set-token / sign-out) are intentionally NOT remoted
  // at all (see the WorkspaceService.handle GitHub section), so they never
  // appear here.
  "gh.prCreate",
  "gh.prUpdate",
  "gh.prMarkReady",
  "gh.prMerge",
  "gh.prComment",
  "gh.prRerunFailed",
  "gh.prAutoMerge",
  // Detect + backfill a workspace's PR (prNumber/prState/prUrl) from GitHub for
  // PRs opened outside the engine (agent `gh pr create`, terminal, github.com).
  // Writes only the workspace's OWN row from real GitHub state (no client-
  // supplied PR data), so it's safe under the same restriction gate.
  "gh.prSync",
  // Repository-list mutations — restriction-gated for remote clients (trusted device; no per-op prompt).
  // The desktop is a LOCAL client so its write-through runs without a prompt.
  "project.upsert",
  "project.remove",
  "project.rename",
  "project.bulkUpsert",
  "project.reconcileGithubRemote",
  // Settings TOML writes (user / repo / repo-local layers). Open to paired
  // devices by design: a paired device already holds PTY (= arbitrary file
  // edits), so gating this would be theater. Remote repo targeting is still
  // clamped to repos the owner opened (isKnownRepoRoot in the handler).
  "settings.write",
  // Repository-controlled automation is no longer a host-authority bridge:
  // setup/run commands are resolved engine-side and spawned through the
  // selected repo-code-task boundary. Cloud clients therefore get the same controls
  // as the desktop, still subject to the workspace restriction gate.
  "workspace.rerunSetup",
  "workspace.stopSetup",
  "workspace.startRun",
  "workspace.stopRun",
  // Starts and idles the person's own Design style builds, the same
  // repository-task controls as Run.
  "design.styleBuilds.presence",
  "design.styles.refresh",
  // These mutate only the engine-owned MCP vault/authorization flight. OAuth
  // tokens never leave the engine; begin/complete carries only the short-lived
  // authorization URL/code over the authenticated cloud bridge.
  "mcp.gateway.beginAuth",
  "mcp.gateway.completeAuth",
  "mcp.gateway.disconnect",
  "mcp.gateway.setHeaderSecret",
  "mcp.gateway.setOAuthSecret",
  "mcp.gateway.cancelAuth",
  "mcp.gateway.reconnect",
  // Files-tab manual edit — write one file's content. Open to paired devices on
  // the SAME terms as settings.write (a paired device already holds PTY =
  // arbitrary file edits, so gating this would be theater). The handler still
  // applies the secret denylist + workspace containment, and remote targeting is
  // clamped to repos the owner opened (resolveReadCwd / isKnownRepoRoot).
  "file.write",
  "attachment.write",
]);

/** Operations that can mutate a managed checkout, its index, or refs used by
 * archive/restore. Production routes register their whole promise with the
 * engine's workspace barrier; this service-side set also rejects a late call
 * after a lifecycle flight/journal owns the row. Kept separate from WRITE_OPS:
 * WRITE_OPS is a remote-security allowlist, and widening it would accidentally
 * expose local-only Git controls to relay clients. */
const LIFECYCLE_GATED_WORKSPACE_OPS = new Set<string>([
  "workspace.baseRefresh",
  "design.directory.change",
  "design.page.create",
  "design.page.rename",
  "design.page.delete",
  "design.canvas.item.put",
  "design.canvas.item.delete",
  "design.themes.update",
  "design.component.move",
  "design.capture",
  // Starts a capture render like design.capture; archive drains it first.
  "design.preview",
  "design.thumbnails.render",
  "design.recordings.render",
  "design.initialize",
  "file.write",
  "attachment.write",
  // These are normally reads, but a window containing a legacy transcript
  // image copies it into `.context` before returning. Register the whole
  // operation so archive/delete cannot move the checkout mid-migration.
  "messages.window",
  "messages.windowOlder",
  "design.frame.create",
  "design.frame.rename",
  "design.frame.duplicate",
  "design.frame.delete",
  "design.canvas.update",
  "design.frames.move",
  "design.node.styles",
  "design.node.transfer",
  "design.node.text",
  "design.node.html",
  "design.transaction.apply",
  "design.review.resolve",
  "design.review.capture",
  "design.history.undo",
  "design.history.redo",
  "design.asset.insert",
  "design.token.update",
  "design.stage",
  "design.unstage",
  "design.save",
  "design.commit",
  // Creates files under `.context/` — archive's snapshot force-adds that
  // tree, so a mid-flight scaffold must drain first.
  "context.graph.scaffold",
  // Rewrites the checkout AND the index (sparse patterns + skip-worktree
  // bits), so it belongs on the barrier for the same reason checkoutBranch
  // does: archive/delete drains in-flight work before snapshotting or removing
  // a worktree, and an unregistered sparse-checkout would still be
  // materializing or deleting folders underneath it.
  "workspace.setWorkingDirectories",
  // A mode switch may initialize an uncommitted Design foundation and publish
  // a new surface snapshot, so archive/delete must drain it — and it must be
  // refused once a lifecycle flight owns the row.
  "workspace.setMode",
  "git.stage",
  "git.unstage",
  "git.discard",
  "git.clean",
  "git.commit",
  "git.push",
  "git.pull",
  "git.rebase",
  "git.fetch",
  "git.stashSave",
  "git.stashPop",
  "git.checkoutBranch",
  "git.createBranch",
  "git.renameBranch",
  "git.changeTarget",
  "git.reset",
  "git.restore",
  "git.merge",
  "git.cherryPick",
  "git.revert",
  "git.continue",
  "git.abort",
  "git.stashApply",
  "git.stashDrop",
  "git.deleteBranch",
  "git.stageHunk",
  "git.unstageHunk",
  "git.discardHunk",
  "git.tagCreate",
  "git.tagDelete",
  "gh.prCreate",
  "gh.prMerge",
  "turns.reset",
  "turns.undoReset",
  "workspace.continueOnNewBranch",
  "workspace.proposeBranchName",
  "detach.start",
]);

/** Serialized ops that only touch their own worktree's index and files. They
 * skip the repository lane, so they never wait for a push, fetch or commit in
 * another workspace of the same repository. */
const WORKTREE_ONLY_GIT_MUTATION_OPS = new Set<string>([
  "design.directory.change",
  "design.stage",
  "design.unstage",
  "git.stage",
  "git.unstage",
  "git.discard",
  "git.clean",
  "git.restore",
  "git.stageHunk",
  "git.unstageHunk",
  "git.discardHunk",
]);

/** Zeros-owned operations that mutate a worktree's Git index or refs. Code and
 * Design editing remain fully concurrent; only these short history/index
 * transitions share a per-physical-worktree FIFO lane. Raw Git commands from
 * unrestricted native Code agents remain outside Zeros' coordinator and rely
 * on Git's own lock files, so callers must still surface a lock conflict rather
 * than retrying through another execution backend. */
const SERIALIZED_GIT_MUTATION_OPS = new Set<string>([
  // Moves a folder other Git transitions of this checkout read.
  "design.directory.change",
  "design.initialize",
  "design.stage",
  "design.unstage",
  "design.commit",
  // Mode entry may initialize and validate the same Design draft that Git
  // rewrites protect. It shares the physical-worktree lane so two windows
  // cannot publish conflicting transitions from the same stale row snapshot.
  "workspace.setMode",
  "workspace.setWorkingDirectories",
  "git.stage",
  "git.unstage",
  "git.discard",
  "git.clean",
  "git.commit",
  "git.push",
  "git.pull",
  "git.rebase",
  "git.fetch",
  "git.stashSave",
  "git.stashPop",
  "git.checkoutBranch",
  "git.createBranch",
  "git.renameBranch",
  "git.changeTarget",
  "git.reset",
  "git.restore",
  "git.merge",
  "git.cherryPick",
  "git.revert",
  "git.continue",
  "git.abort",
  "git.stashApply",
  "git.stashDrop",
  "git.deleteBranch",
  "git.stageHunk",
  "git.unstageHunk",
  "git.discardHunk",
  "git.tagCreate",
  "git.tagDelete",
  "gh.prCreate",
  "gh.prMerge",
  "turns.reset",
  "turns.undoReset",
  "workspace.continueOnNewBranch",
  "workspace.proposeBranchName",
  "detach.start",
]);

/** Serialized ops that write files into the checkout, also when they stop halfway. Git LFS files follow after them. */
const FILE_WRITING_GIT_OPS = new Set<string>([
  "git.discard",
  "git.discardHunk",
  "git.pull",
  "git.rebase",
  "git.stashSave",
  "git.stashPop",
  "git.stashApply",
  "git.checkoutBranch",
  "git.createBranch",
  "git.reset",
  "git.restore",
  "git.merge",
  "git.cherryPick",
  "git.revert",
  "git.continue",
  "git.abort",
  "turns.reset",
  "turns.undoReset",
  "workspace.continueOnNewBranch",
  "workspace.setWorkingDirectories",
]);

/** These handlers write the active document or its canvas context. Resolve
 * their directory for the whole async operation, just like Design reads. */
const DESIGN_DOCUMENT_MUTATIONS = new Set<string>([
  "design.page.create",
  "design.page.rename",
  "design.page.delete",
  "design.canvas.item.put",
  "design.canvas.item.delete",
  "design.themes.update",
  "design.component.move",
  "design.transaction.apply",
  "design.review.resolve",
  "design.history.undo",
  "design.history.redo",
  "design.token.update",
  "design.selection.set",
  "design.screenshot.set",
  "design.runtime.audit",
  "design.frame.create",
  "design.frame.rename",
  "design.frame.duplicate",
  "design.frame.delete",
  "design.canvas.update",
  "design.frames.move",
  "design.node.styles",
  "design.node.transfer",
  "design.node.text",
  "design.node.html",
  "design.asset.insert",
  "design.stage",
  "design.unstage",
  "design.save",
  "design.commit",
]);
const MAX_DESIGN_DESCENDANT_SCAN_ENTRIES = 65_536;

/** Recognizes design territory the way the agent boundary does: by MARKER, not
 *  by name.
 *
 *  The pointer name alone was never sufficient. `designDirectoryNameFor` is an
 *  in-memory registry primed by entering Design mode, resolving the pointer,
 *  building an agent territory, or changing the setting — none of which run on
 *  a plain code-mode workspace load. Until something primed it the registry
 *  answered with the DEFAULT name, so a renamed or nested design folder
 *  (`apps/web/designs`) matched nothing and every code-side write into it was
 *  allowed. A repo may also hold SEVERAL design folders, of which the pointer
 *  names only the active one; the others are design territory too.
 *
 *  `.zeros-canvas.json` is the same evidence `discoverDesignDirectories` uses,
 *  so recognition needs no priming, survives renames, and covers every design
 *  folder at once. The file has to exist on disk to be written, so its marker
 *  is on disk as well — the git-based discovery stays the authority for the
 *  territory/boundary, which additionally needs the HEAD-and-index view.
 *
 *  The primed pointer is UNIONED in, never intersected: a folder reserved for
 *  first use has no marker yet, and more evidence may only refuse more. The
 *  workspace root itself is never probed — a marker there would otherwise turn
 *  the whole repository read-only. */
function makeDesignPathRecognizer(
  workspacePath: string,
  pointerName: string | undefined,
): (candidate: string) => boolean {
  const registeredPaths = [
    ...registeredDesignDirectories(workspacePath),
    ...DESIGN_METADATA_PROTECTED_PATHS,
  ];
  // One `git.stage` can carry thousands of paths that share a handful of
  // directories, so each directory is probed at most once per operation.
  const probed = new Map<string, boolean>();
  const hasMarker = (relativeDir: string): boolean => {
    const cached = probed.get(relativeDir);
    if (cached !== undefined) return cached;
    const found = fs.existsSync(
      nodePath.join(
        workspacePath,
        ...relativeDir.split("/"),
        DESIGN_CANVAS_FILE,
      ),
    );
    probed.set(relativeDir, found);
    return found;
  };
  const descendantProbes = new Map<string, boolean>();
  const containsMarker = (relativeDir: string): boolean => {
    const cached = descendantProbes.get(relativeDir);
    if (cached !== undefined) return cached;
    const pending = [nodePath.join(workspacePath, ...relativeDir.split("/"))];
    let visited = 0;
    while (pending.length > 0) {
      const directory = pending.pop()!;
      let metadata: fs.Stats;
      let entries: fs.Dirent[];
      try {
        metadata = fs.lstatSync(directory);
        if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
          descendantProbes.set(relativeDir, false);
          return false;
        }
        entries = fs.readdirSync(directory, { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          descendantProbes.set(relativeDir, false);
          return false;
        }
        // If Git was handed this directory but the trusted bridge cannot
        // inspect it, refusing is safer than allowing a subtree sweep whose
        // Design overlap is unknown.
        descendantProbes.set(relativeDir, true);
        return true;
      }
      // A nested repository is an opaque gitlink/embedded-repo path to the
      // current owner. Git does not recurse into it, so neither should this
      // repository's Design guard.
      if (entries.some((entry) => entry.name === ".git")) continue;
      for (const entry of entries) {
        visited += 1;
        if (visited > MAX_DESIGN_DESCENDANT_SCAN_ENTRIES) {
          descendantProbes.set(relativeDir, true);
          return true;
        }
        if (entry.name === DESIGN_CANVAS_FILE) {
          descendantProbes.set(relativeDir, true);
          return true;
        }
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          pending.push(nodePath.join(directory, entry.name));
        }
      }
    }
    descendantProbes.set(relativeDir, false);
    return false;
  };
  return (candidate: string): boolean => {
    const normalized = normalizeRepoMutationPath(candidate);
    if (!normalized) return false;
    if (
      isDesignMetadataRepoPath(normalized) ||
      registeredPaths.some((root) =>
        repoMutationPathOverlapsDesignRoot(normalized, root),
      )
    )
      return true;
    if (
      pointerName &&
      (normalized === pointerName || normalized.startsWith(`${pointerName}/`))
    ) {
      return true;
    }
    const segments = normalized
      .split("/")
      .filter((segment) => segment.length > 0);
    // A marker at depth >= 1 establishes the folder containing it as Design
    // territory. Treat the marker itself as protected before it exists, too,
    // so the generic code editor cannot manufacture a new Design document and
    // continue writing it through code authority. A root-level marker remains
    // invalid recognition and is deliberately not special-cased.
    if (
      segments.length > 1 &&
      segments[segments.length - 1] === DESIGN_CANVAS_FILE
    ) {
      return true;
    }
    // Depth 0 is the workspace root and is deliberately skipped.
    for (let depth = segments.length; depth >= 1; depth -= 1) {
      if (hasMarker(segments.slice(0, depth).join("/"))) return true;
    }
    return containsMarker(normalized);
  };
}

function normalizeRepoMutationPath(candidate: string): string | null {
  const slash = candidate.replace(/\\/g, "/");
  if (!slash || slash.startsWith("/") || /^[A-Za-z]:\//.test(slash)) {
    return null;
  }
  const normalized = nodePath.posix.normalize(slash).replace(/\/+$/, "");
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return null;
  }
  return normalized.replace(/^\.\//, "");
}

/** Existing registration can be repaired without parsing its conflicted
 * source. Ordinary TOML files cannot become new registrations through Files. */
async function isExistingDesignManifest(cwd: string, candidate: string): Promise<boolean> {
  const normalized = normalizeRepoMutationPath(candidate);
  if (!normalized || !fs.existsSync(nodePath.resolve(cwd, normalized))) return false;
  const parent = nodePath.posix.dirname(normalized);
  const directory = nodePath.posix.basename(parent) === "meta" ? nodePath.posix.dirname(parent) : parent;
  try {
    const layout = readDirectoryDesignLayout(cwd, directory);
    if (layout) return layout.manifestFile === normalized;
  } catch { /* Source repair may need HEAD's identity. */ }
  if (activeDesignDirectoryNameFor(cwd) === directory ||
      (await stickyRecognizedDesignDirectories(cwd)).includes(directory)) return true;
  const registered = await designRegistrationsAtGitRef(cwd, "HEAD").catch(() => []);
  return registered.some(entry => entry.path === directory);
}

/** The bridge's path arrays are exact repository paths, never Git pathspec
 * programs. `--` ends option parsing but does not disable `:(top)`, glob, or
 * exclude expansion, so lower Git helpers wrap every validated path in
 * `:(literal)`. This gate rejects only values that cannot name a
 * repository-relative path; metacharacters remain valid filename bytes. */
function assertLiteralGitMutationPaths(
  paths: readonly string[],
  action: string,
): void {
  for (const candidate of paths) {
    const normalized = normalizeRepoMutationPath(candidate);
    if (!normalized || candidate.includes("\0")) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: `${action} requires exact repository-relative paths.`,
        remediation: "Select the exact files in the Changes view and retry.",
      });
    }
  }
}

/** Every Design folder the Working Folders picker must lock.
 *
 *  Deliberately GIT-based rather than the on-disk marker walk used by the write
 *  guard: this is the one place that has to see a design folder which is
 *  already excluded from the checkout, so that unticking it can never be the
 *  thing that hides it from every later check. `discoverDesignDirectories`
 *  reads the index and HEAD, so a folder off disk is still found. The primed
 *  pointer is unioned in for a folder reserved before its first save.
 *
 *  Discovery failure yields the pointer alone rather than an empty list: fewer
 *  locks would be the unsafe direction. */
async function designRootsForWorkingDirectories(
  cwd: string,
): Promise<string[]> {
  const roots = new Set<string>();
  for (const metadata of DESIGN_METADATA_PROTECTED_PATHS) roots.add(metadata);
  const pointer = activeDesignDirectoryNameFor(cwd);
  if (pointer) roots.add(pointer);
  try {
    const [discovered, sticky] = await Promise.all([
      discoverDesignDirectories(cwd),
      stickyRecognizedDesignDirectories(cwd),
    ]);
    for (const directory of [...discovered, ...sticky]) {
      roots.add(directory);
    }
  } catch {
    // A non-Git or unborn checkout has no Working Folders feature at all, so
    // there is nothing left to protect here.
  }
  return [...roots];
}

function repoMutationPathOverlapsDesignRoot(
  candidate: string,
  designRoot: string,
): boolean {
  return sharedRepoPathOverlapsDesignRoot(candidate, designRoot);
}

/** Return code-side paths inside or containing any Design directory. Git
 *  treats a directory path as its complete subtree, so an ancestor is just as
 *  authority-sensitive as a file below the root. The fast path uses current
 *  on-disk markers and the active/prospective pointer. If that finds nothing,
 *  consult Git HEAD/index plus sticky engine recognition so an externally
 *  deleted marker cannot reopen an inactive Design root to the trusted
 *  Files/Git bridge or the next execution boundary. */
async function designPathsInCodeMutation(
  workspaceId: string,
  paths: readonly string[],
  resolvedWorkspacePath?: string,
): Promise<string[]> {
  const workspace = getWorkspaceById(workspaceId);
  const workspacePath = workspace?.path ?? resolvedWorkspacePath;
  if (!workspacePath) return [];
  const activeDesignRoot = activeDesignDirectoryNameFor(workspacePath);
  const isDesignPath = makeDesignPathRecognizer(
    workspacePath,
    activeDesignRoot,
  );
  const immediate = paths.filter(
    (candidate) =>
      isDesignMetadataRepoPath(candidate) ||
      DESIGN_METADATA_PROTECTED_PATHS.some((metadata) =>
        repoMutationPathOverlapsDesignRoot(candidate, metadata),
      ) ||
      isDesignPath(candidate) ||
      (activeDesignRoot &&
        repoMutationPathOverlapsDesignRoot(candidate, activeDesignRoot)),
  );
  if (immediate.length > 0) return immediate;

  let recognized: string[];
  try {
    const [gitRecognized, stickyRecognized] = await Promise.all([
      discoverDesignDirectories(workspacePath),
      stickyRecognizedDesignDirectories(workspacePath),
    ]);
    recognized = [...new Set([...gitRecognized, ...stickyRecognized])];
  } catch (cause) {
    throw new GitError({
      code: "GIT_COMMAND_FAILED",
      message: "Could not verify the repository's Design territory.",
      cause,
      remediation:
        "Retry after Git is available; code-side writes remain refused until Design territory can be verified.",
      context: { workspaceId },
    });
  }
  if (recognized.length === 0) return [];
  return paths.filter((candidate) =>
    recognized.some((root) =>
      repoMutationPathOverlapsDesignRoot(candidate, root),
    ),
  );
}

/** Retained API-only/remote authoring policy. Local Files and explicit Git
 * operations share the checkout with the canvas; lifecycle files stay managed. */
async function assertNoDesignPathWrites(
  workspaceId: string,
  paths: readonly string[],
  action: string,
  resolvedWorkspacePath?: string,
): Promise<void> {
  const offending = await designPathsInCodeMutation(
    workspaceId,
    paths,
    resolvedWorkspacePath,
  );
  if (offending.length === 0) return;
  throw new GitError({
    code: "VALIDATION_FAILED",
    message:
      offending.length === 1
        ? `"${offending[0]}" is inside the design directory — ${action} is refused for design files.`
        : `${offending.length} paths are inside the design directory — ${action} is refused for design files.`,
    remediation:
      "Edit Design files in Design view, then use the dedicated Design stage and commit actions.",
    context: { workspaceId },
  });
}

/** Read (non-mutating) ops a RELAY client is permitted to invoke — the
 *  deny-by-default allowlist for remote reads (the engine gates on this BEFORE
 *  dispatch; see ZerosEngine.handleWorkspaceMessage). It covers the bounded
 *  remote surface exposed by renderer/platform/bridge/workspace-bridge.ts. A
 *  read NOT listed here is refused for remote clients, so an unknown/future op
 *  cannot silently expose data. LOCAL desktop clients bypass this gate.
 *
 *  Notes:
 *   • `workspace.get`, `workspace.lifecycleStatus`, and
 *     `workspace.createFromBranchStatus` are intentionally ABSENT — they are
 *     exact local timeout-recovery probes, not remote collection reads, so
 *     deny-by-default applies.
 *   • Write ops are NOT here; they stay gated by WRITE_OPS + the restriction list.
 *   • Chat-list mutations (chats.upsert/delete/bulkUpsert, messages.import/
 *     clear/truncateFrom) are the user's own metadata and are neither writes
 *     nor reads — they are not gated by this allowlist (a remote client edits
 *     its own chat list freely, matching the existing WRITE_OPS exclusion). */
const REMOTE_READABLE = new Set<string>([
  "design.page.select",
  "codeReview.list",
  // Workspaces + projects (repository navigation / workspace picker)
  "workspace.list",
  "project.list",
  // Chats sidebar + handoff picker
  "chats.list",
  "chats.summariesForFolder",
  // Incremental delta sync
  "db.head",
  "db.pull",
  // Transcripts
  "messages.window",
  "messages.windowOlder",
  "messages.prompts",
  "messages.search",
  // Files. `file.ignored` is deliberately NOT here — see its handler.
  "file.tree",
  "file.read",
  "file.readRange",
  // Host folder picker (browse to open a project remotely)
  "fs.listDir",
  // Git reads
  "git.status",
  "git.changeCounts",
  "git.changeLineCounts",
  "git.diff",
  "git.show",
  "git.blame",
  "git.log",
  "git.branches",
  "git.remoteBranches",
  "git.repoBranchCatalog",
  "git.hasChanges",
  // Turn reads (footer pills, per-turn changes filter, per-turn diff, and
  // which chat made a pull request's commits)
  "turns.list",
  "turns.get",
  "turns.diff",
  "turns.commits",
  // GitHub PR reads
  "gh.authStatus",
  "gh.repoOwnerAvatar",
  "gh.repoAccess",
  "gh.prList",
  "gh.branchList",
  "gh.prGet",
  "gh.prChecks",
  "gh.prCheckAnnotations",
  "gh.prCheckLog",
  "gh.prCommits",
  "gh.prReviews",
  "gh.prInlineReview",
  "gh.prReviewDiff",
  // Settings TOML reads (secret-shaped env values are masked for remote
  // clients in the handler; settings.migrateLegacy stays LOCAL-ONLY).
  "settings.resolve",
  "settings.read",
  // Setup/run status and bounded logs are ordinary workspace state in a cloud
  // workspace, not local-host data. Their command execution stays contained.
  "workspace.setupInfo",
  "workspace.runInfo",
  "workspace.runLog",
  // Gateway status/composition contains endpoint names and redacted state, not
  // bearer credentials. It is required for cloud MCP parity.
  "mcp.resolveComposed",
  "mcp.gateway.status",
  "mcp.validateWorkingDirectory",
  "tools.session.list",
  "tools.session.inventory",
  SCOPED_SESSION_INVENTORY_OP,
  COUNTED_SESSION_INVENTORY_OP,
  LABELED_SESSION_INVENTORY_OP,
  REPOSITORY_SESSION_INVENTORY_OP,
]);

/** Chat/transcript LIST mutations a remote client may issue without host
 *  approval. These are the user's OWN metadata (the chat sidebar + a chat's
 *  transcript), not repo writes — prompting the desktop on every chat-title
 *  edit would be absurd — so they sit in neither WRITE_OPS nor REMOTE_READABLE.
 *  They ARE part of the remote allowlist (deny-by-default), so an unknown
 *  mutation op is still refused. Enumerated 1:1 from the non-read helpers in
 *  apps/desktop/src/renderer/platform/bridge/workspace-bridge.ts (chats.* upserts/deletes + messages.*
 *  import/clear/truncate), except chats.clearProviderIdentity: that removes a
 *  host-learned provider capability and is deliberately local-only. Local
 *  desktop clients bypass the gate entirely. */
const REMOTE_METADATA_OPS = new Set<string>([
  "chats.setComposerMode",
  "chats.upsert",
  "chats.delete",
  "chats.bulkUpsert",
  "messages.import",
  "messages.clear",
  "messages.truncateFrom",
]);

/** Top-level settings keys a cloud client may NOT write (any layer).
 *
 *  `scripts`, `providers`, `env_files`, and `mcp` used to be denied because the
 *  retired relay model could turn them into unsandboxed host execution. That
 *  would now be both a parity bug and a misleading security boundary: every
 *  repository script runs under `repo-code-task`, while provider binaries,
 *  plugins, and stdio MCP children inherit the selected `agent-code` boundary.
 *  Env-file paths remain repo-relative and their names are filtered again at
 *  spawn. Qualified cloud workspaces therefore get the same settings surface
 *  as local workspaces without granting engine authority.
 *
 *  `design` is different: it selects engine-owned mutation territory. It stays
 *  on the typed Design-directory transition path instead of a generic remote
 *  settings patch. The `env` table's plain values are cloud-writable, but a
 *  secret-shaped name is still refused here (see `secretEnvNamesInPatch`) and
 *  all code-injection / credential-redirect / secret-shaped names are scrubbed
 *  again in `spawn-env.ts`. */
const REMOTE_WRITE_DENYLIST = [
  // This pointer selects the engine-owned Design mutation territory and changes
  // future Zeros-agent authority. It must use the explicit transition surface.
  "design",
] as const;

/** A remote client may freely edit its OWN chat metadata (title, pin, model,
 *  effort…), but some fields are host-local capabilities or identity learned
 *  by the host and must survive an incomplete untrusted wire object:
 *    • `additionalDirectories` widens the host Claude agent's sanctioned
 *      filesystem scope (→ ZEROS_ADDITIONAL_DIRS → SDK `Options.additionalDirectories`
 *      on the next respawn). Letting a paired-but-untrusted device upsert arbitrary
 *      absolute paths would expand local file access with no host prompt — the same
 *      class of leak the `RESOLVE_AGENT_BINARY` handler refuses for remote clients.
 *    • `fast` flips run mode (cost/behavior) and has no remote picker.
 *    • `providerBinding` / `providerMetadata` attach the chat to the provider's
 *      durable conversation. Protocol-v8 peers predating these fields omit them;
 *      their routine sync must not detach every host conversation.
 *  On a remote upsert we keep whatever the host already persisted (or the safe
 *  default for a brand-new chat) for capabilities. Provider identity is
 *  slightly different: the engine can learn it from a stream immediately
 *  before the local renderer archives/unmounts, so an incomplete SAME-agent
 *  write from either client must preserve the newer DB value. Changing agent
 *  is still the explicit clear boundary. See the remote-client trust boundary. */
function preserveProviderIdentity(
  c: ChatRow,
  existing: ChatRow | null = getChat(c.id),
): ChatRow {
  // A reset explicitly detached this chat's native history. A renderer that
  // has not received the invalidation yet must not attach that old history
  // again. New bindings for this generation come only from the engine.
  if (existing?.agentId === c.agentId && getConversationContext(c.id)?.generation) {
    return {
      ...c,
      sessionId: existing.sessionId,
      providerBinding: existing.providerBinding ?? null,
      providerMetadata: existing.providerMetadata ?? null,
    };
  }
  const incomingProviderBinding =
    c.providerBinding?.providerId === c.agentId ? c.providerBinding : null;
  const existingProviderBinding =
    existing?.providerBinding?.providerId === c.agentId
      ? existing.providerBinding
      : null;
  // Once SQLite has a same-agent binding it is the host-authoritative value:
  // the engine writes provider refinements there before notifying renderers,
  // so either a missing OR a different incoming value may be a stale surface
  // racing that notification. Replacing it requires the explicit guarded
  // clear operation (or an agent switch), after which a new binding can attach.
  const providerBinding =
    existingProviderBinding ?? incomingProviderBinding ?? null;
  const providerMetadata = existingProviderBinding
    ? sameProviderBinding(existingProviderBinding, incomingProviderBinding)
      ? (c.providerMetadata ?? existing?.providerMetadata ?? null)
      : (existing?.providerMetadata ?? null)
    : incomingProviderBinding
      ? (c.providerMetadata ?? null)
      : null;
  return {
    ...c,
    providerBinding,
    providerMetadata: providerBinding ? providerMetadata : null,
  };
}

function preserveHostOnlyFields(c: ChatRow): ChatRow {
  const existing = getChat(c.id);
  return {
    ...preserveProviderIdentity(c, existing),
    additionalDirectories: existing?.additionalDirectories ?? [],
    fast: existing?.fast ?? false, speed: existing?.speed,
  };
}

const workspaceKind = (
  p: Params,
  key = "kind",
): "code" | "design" | undefined => {
  const value = p[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "code" || value === "design") return value;
  throw new GitError({
    code: "VALIDATION_FAILED",
    message: `'${key}' must be "code" or "design"`,
  });
};
const workspacePlacement = (p: Params): "local" | "cloud" | undefined => {
  const value = p.placement;
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "local" || value === "cloud") return value;
  throw new GitError({
    code: "VALIDATION_FAILED",
    message: `'placement' must be "local" or "cloud"`,
  });
};

function localCreatePullRequest(value: unknown) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GitError({ code: "VALIDATION_FAILED", message: "Invalid pull request source" });
  }
  const source = value as Params;
  const headBranch = optStr(source, "headBranch");
  const url = optStr(source, "url");
  const headRepository = optStr(source, "headRepository");
  return {
    number: reqNum(source, "number"),
    remote: reqStr(source, "remote"),
    headSha: optStr(source, "headSha") ?? "",
    targetBranch: reqStr(source, "targetBranch"),
    ...(headBranch !== undefined ? { headBranch } : {}),
    ...(url !== undefined && /^https:\/\/github\.com\/[^/?#]+\/[^/?#]+\/pull\/[1-9][0-9]*$/i.test(url) ? { url } : {}),
    ...(headRepository !== undefined ? { headRepository } : {}),
  };
}

/** A fork names only the workspace it copies. The engine finds the commit, the base branch and the files itself. */
function localCreateFork(params: Params): WorkspaceForkRequest | undefined {
  if (params.fork === undefined) return undefined;
  const own = ["baseBranch", "basePullRequest", "continueSource", "targetBranch", "setupScript", "copyPaths", "symlinkPaths"];
  if (!params.fork || typeof params.fork !== "object" || Array.isArray(params.fork) ||
      own.some((name) => params[name] !== undefined) || workspaceKind(params) === "design") {
    throw new GitError({ code: "VALIDATION_FAILED", message: "Invalid workspace fork" });
  }
  const fork = params.fork as Params;
  return { workspaceId: reqStr(fork, "workspaceId"), leaveBehind: optStrArr(fork, "leaveBehind") ?? [] };
}
const strArr = (p: Params, k: string): string[] =>
  Array.isArray(p[k])
    ? (p[k] as unknown[]).filter((x): x is string => typeof x === "string")
    : [];

interface DesignTerritoryTransitionTarget {
  workspaceId: string;
  designDirectory: string;
}

function archiveAnswers(params: Params) {
  return {
    keepBranch: optBool(params, "keepBranch"),
    confirmedUnpushedHead: optStr(params, "confirmedUnpushedHead"),
    confirmedLoss: ArchiveLossSchema.safeParse(params.confirmedLoss).data,
    confirmedSubmodules: Array.isArray(params.confirmedSubmodules)
      ? params.confirmedSubmodules.filter((name): name is string => typeof name === "string") : undefined,
  };
}

export class WorkspaceService {
  private readonly catalogReader = new DesignCatalogReader();
  private readonly previewJobs = new DesignPreviewJobs();
  private readonly fileSearches = new FileSearches(async (request, push, signal) =>
    searchFiles(this.resolveReadCwd(request.workspaceId, false), request, push, signal));
  private readonly designRouteHost: DesignWorkspaceRouteHost = {
    readDesignNavigation: (workspaceId, remote, hostLocalResources, options) =>
      this.withDesignReadWorkspace(workspaceId, remote, async ({ workspace, root, designDirectory }) => {
        try {
          const navigation = await readDesignNavigationSnapshot(root, undefined, { pageHashes: options?.pageHashes === true });
          noteDesignSnapshotDirectory(root, designDirectory);
          return {
            ...navigation,
            owner: { workspaceId: workspace.id, directoryId: navigation.directoryId,
              organizationId: workspace.organizationId ?? null, placement: "local" },
            snapshot: { ...navigation.snapshot, directoryId: navigation.directoryId, directory: designDirectory,
              protocolCapability: hostLocalResources ? this.designProtocolCapabilityProvider?.(workspace.id) ?? null : null },
          };
        } catch (error) {
          if (error instanceof DesignCatalogError) return { unavailable: error.reason };
          throw error;
        }
      }),
    previewJobs: this.previewJobs,
    readDesignCatalog: (input, remote, admission) => this.readDesignCatalog(input, remote, admission),
    resolveDesignWorkspace: (workspaceId, remote) =>
      this.resolveDesignWorkspace(workspaceId, remote),
    resolveReadCwd: (workspaceId, remote) =>
      this.resolveReadCwd(workspaceId, remote),
    withDesignReadWorkspace: (workspaceId, remote, read) =>
      this.withDesignReadWorkspace(workspaceId, remote, read),
    designHistoryState: (workspacePath, create) =>
      this.designHistoryState(workspacePath, create),
    recordDesignHistory: (workspacePath, entry) =>
      this.recordDesignHistory(workspacePath, entry),
    pruneDesignHistoryFrames: (workspacePath, frames, folder) =>
      this.pruneDesignHistoryFrames(workspacePath, frames, folder),
    readDesignSnapshot: (workspace, remote, options) =>
      this.readDesignSnapshot(workspace, remote, options),
    readDesignSnapshotRequest: (workspaceId, remote, hostLocalResources, includeComponentIdentity) =>
      this.readDesignSnapshotRequest(workspaceId, remote, hostLocalResources, includeComponentIdentity),
    withDesignDirectoryChange: (workspaceId, run) => this.withDesignDirectoryChange(workspaceId, run),
    designAgentsAtWork: (workspaceId) => this.agentsAtWork?.(workspaceId) ?? false,
    renameDesignHistory: (workspacePath, rename) => this.renameDesignHistory(workspacePath, rename),
  };

  /** Engine-owned authority transition around a mutation that changes the
   * active Design territory. The service owns the settings/document operation;
   * the engine owns spawned agents, so neither side can close this race alone.
   * Production always wires this before serving requests. */
  private designTerritoryTransitioner:
    | ((
        targets: readonly DesignTerritoryTransitionTarget[],
        mutation: () => Promise<unknown>,
      ) => Promise<unknown>)
    | null = null;

  /** Finishes deleted chats in the background, also those of an earlier run. */
  readonly chatErasures = new ChatErasures();

  constructor(private readonly root: string) {
    // v11: hand the chats DB layer an authoritative folder→workspaceId resolver
    // so every chat upsert caches its owning workspace (db/chats.ts stays free of
    // a workspace-service import). Bound to this instance to read the live
    // registry; safe to wire in the constructor since it's only invoked later, at
    // upsert/backfill time — never before the DB is migrated.
    setChatWorkspaceResolver((folder) => this.workspaceIdForCwd(folder));
    setSyntheticGitWorkspaceResolver((workspaceId) =>
      workspaceId === LOCAL_MAIN_WORKSPACE_ID ? this.localMainEntry() : null,
    );
  }

  /** Live accessor for the engine's MCP gateway (created lazily after this
   *  service), wired by the engine so the mcp.gateway.* ops can reach it. */
  private gatewayAccessor: ((repoRoot?: string) => McpGateway | null | Promise<McpGateway | null>) | null = null;
  private mcpCommit?: McpSettingsCommit;
  setMcpCommit(commit: McpSettingsCommit): void { this.mcpCommit = commit; }
  private mcpSerialize?: McpSettingsSerialize;
  setMcpSettingsLock(serialize: McpSettingsSerialize): void { this.mcpSerialize = serialize; }
  private mcpLocalStore?: McpLocalStoreDeps;
  setMcpLocalStore(store: McpLocalStoreDeps): void { this.mcpLocalStore = store; }
  private mcpProbe?: (input: unknown, secrets: Record<string, unknown>, repoRoot?: string, requestId?: string, cancel?: boolean) => Promise<unknown>;
  setMcpProbe(probe: NonNullable<WorkspaceService["mcpProbe"]>): void { this.mcpProbe = probe; }
  /** Retry on a This computer command server: runs the SAVED command once (by name, never a draft). */
  private mcpCommandRun?: (name: string, repoRoot: string | undefined, requestId: string, cancel: boolean, shown?: { command: string; args: string[] }) => Promise<unknown>;
  setMcpCommandRun(run: NonNullable<WorkspaceService["mcpCommandRun"]>): void { this.mcpCommandRun = run; }
  /** Every live MCP gateway: This computer's, projects' and workspaces' organization ones (C5). */
  private mcpGateways?: () => Promise<readonly McpRetryGateway[]>;
  setMcpGateways(read: NonNullable<WorkspaceService["mcpGateways"]>): void { this.mcpGateways = read; }
  private mcpServerLogs?: () => McpServerLogEntry[];
  setMcpServerLogs(read: NonNullable<WorkspaceService["mcpServerLogs"]>): void { this.mcpServerLogs = read; }
  private mcpOrganizationStatus?: () => OrganizationMcpStatus[];
  setMcpOrganizationStatus(read: NonNullable<WorkspaceService["mcpOrganizationStatus"]>): void { this.mcpOrganizationStatus = read; }
  private nativeExtensionReader:
    | ((query: ExtensionQuery) => Promise<ExtensionInventory | null>)
    | null = null;
  setNativeExtensionReader(
    reader: (query: ExtensionQuery) => Promise<ExtensionInventory | null>,
  ): void {
    this.nativeExtensionReader = reader;
  }
  private codexProviders?: (command: CodexProviderCommand) => Promise<ProviderResult>;
  setCodexProviderManagement(manage: (command: CodexProviderCommand) => Promise<ProviderResult>) {
    this.codexProviders = manage;
  }
  private sessionToolAccess: {
    inventory?(
      agentId: string,
      sessionId: string,
      cwd: string,
    ): Promise<SessionToolsInventorySnapshot>;
    list(
      agentId: string,
      sessionId: string,
      cwd: string,
    ): Promise<SessionToolsSnapshot>;
    authenticate(
      agentId: string,
      sessionId: string,
      cwd: string,
      toolId: string,
    ): Promise<{ authorizationUrl: string }>;
  } | null = null;
  setSessionToolAccess(
    access: NonNullable<WorkspaceService["sessionToolAccess"]>,
  ): void {
    this.sessionToolAccess = access;
  }
  setGatewayAccessor(fn: NonNullable<WorkspaceService["gatewayAccessor"]>): void {
    this.gatewayAccessor = fn;
  }
  /** Per-launch capability used only by the local Electron custom protocol.
   * Remote renderers use srcDoc and never receive this host-local authority. */
  private designProtocolCapabilityProvider:
    | ((workspaceId: string) => string)
    | null = null;
  /** Concurrent renderer siblings and a safe read retry must share one cold
   * parse/lint/render pass. This retains only in-flight work; filesystem and
   * mutation generations remain authoritative for every later request. */
  private readonly designSnapshotFlights = new Map<
    string,
    Promise<DesignWorkspaceSnapshot & { protocolCapability: string | null }>
  >();
  /** Claim an aggregate snapshot request before asynchronous pointer and
   * discovery work. Otherwise a fast read can finish before a concurrent
   * sibling reaches the lower-level parse flight. */
  private readonly designSnapshotRequestFlights = new Map<
    string,
    Promise<DesignWorkspaceSnapshot & { protocolCapability: string | null }>
  >();
  /** The snapshot-read fence epoch each in-flight read started in. A request
   * made after the watcher (or an agent edit) fenced the checkout never joins
   * an older flight; see `design/snapshot-epoch.ts`. */
  private readonly designSnapshotFlightEpochs = new WeakMap<
    Promise<unknown>,
    string
  >();
  /** One bounded workspace-wide ordering layer sits above DesignApi's
   * per-frame stacks. It lets Command-Z restore a deleted frame even when the
   * selected frame changed—or when deletion left the canvas empty. */
  private readonly designHistoryByWorkspace = new Map<
    string,
    WorkspaceDesignHistoryState
  >();
  private readonly designHistoryLayouts = new WeakMap<
    WorkspaceDesignHistoryState,
    { directory: string; generation: string | null }
  >();

  private designHistoryState(
    workspacePath: string,
    create = false,
    actorId?: string,
  ): WorkspaceDesignHistoryState | undefined {
    const key = nodePath.resolve(workspacePath) + (actorId ? `\u0000${actorId}` : "");
    let state = this.designHistoryByWorkspace.get(key);
    const directory = designDirectoryNameFor(workspacePath);
    const generation = designPagesMigrationGeneration(workspacePath, directory);
    const layout = state && this.designHistoryLayouts.get(state);
    if (state && layout && (layout.directory !== directory || layout.generation !== generation)) {
      state.undo = [];
      state.redo = [];
      state.bytes = 0;
    }
    if (!state && create) {
      state = { undo: [], redo: [], bytes: 0 };
      this.designHistoryByWorkspace.set(key, state);
    } else if (state) {
      this.designHistoryByWorkspace.delete(key);
      this.designHistoryByWorkspace.set(key, state);
    }
    if (state) this.designHistoryLayouts.set(state, { directory, generation });
    while (this.designHistoryByWorkspace.size > MAX_DESIGN_HISTORY_WORKSPACES) {
      const oldest = this.designHistoryByWorkspace.keys().next().value as
        | string
        | undefined;
      if (!oldest || oldest === key) break;
      this.designHistoryByWorkspace.delete(oldest);
    }
    return state;
  }

  private recordDesignHistory(
    workspacePath: string,
    entry: WorkspaceDesignHistoryEntry,
    actorId?: string,
  ): void {
    const state = this.designHistoryState(workspacePath, true, actorId)!;
    for (const redo of state.redo) state.bytes -= redo.bytes;
    state.redo = [];
    const previous = state.undo.at(-1);
    if (
      entry.kind === "document" &&
      entry.coalesceKey &&
      previous?.kind === "document" &&
      previous.frame === entry.frame &&
      previous.coalesceKey === entry.coalesceKey &&
      entry.createdAt >= previous.createdAt &&
      entry.createdAt - previous.createdAt <= 750
    ) {
      previous.createdAt = entry.createdAt;
      return;
    }
    state.undo.push(entry);
    state.bytes += entry.bytes;
    pruneWorkspaceDesignHistory(state);
  }

  private forgetDesignHistory(workspacePath: string): void {
    const root = nodePath.resolve(workspacePath);
    for (const key of this.designHistoryByWorkspace.keys()) {
      if (key === root || key.startsWith(`${root}\u0000`)) this.designHistoryByWorkspace.delete(key);
    }
  }
  private pruneDesignHistoryFrames(
    workspacePath: string,
    frames: readonly string[],
    folder?: string,
  ): void {
    const root = nodePath.resolve(workspacePath);
    const directory = designDirectoryNameFor(workspacePath);
    const files = new Set(frames);
    for (const [key, state] of this.designHistoryByWorkspace) {
      if (
        (key === root || key.startsWith(`${root}\u0000`)) &&
        this.designHistoryLayouts.get(state)?.directory === directory
      ) {
        pruneWorkspaceDesignFrameHistory(state, files, folder);
      }
    }
  }
  private renameDesignHistory(workspacePath: string, rename: DesignDirectoryRename): void {
    this.designAgents.renamed(workspacePath, rename);
    const root = nodePath.resolve(workspacePath);
    const generation = designPagesMigrationGeneration(root, rename.to);
    for (const [key, state] of this.designHistoryByWorkspace) {
      if (key !== root && !key.startsWith(`${root}\u0000`)) continue;
      renameWorkspaceDesignHistory(state, rename);
      const layout = this.designHistoryLayouts.get(state);
      if (layout?.directory === rename.from && layout.generation === rename.generation)
        this.designHistoryLayouts.set(state, { directory: rename.to, generation });
    }
  }
  /** The design tools for the agents on this computer. Each one reaches only the workspace of its own conversation. */
  readonly designAgents = new DesignAgentService({
    checkouts: ({ workspaceId }) => {
      const workspace = workspaceId ? this.designAgentWorkspace(workspaceId) : null;
      return workspace ? [workspace] : [];
    },
    record: (root, entry) => this.recordDesignHistory(root, entry),
    // The canvas reads again once the watcher reports the files, and must not get what was read before them.
    changed: fenceDesignSnapshotReads,
  });
  /** Wired by the engine, which owns the running agents. */
  private agentsAtWork: ((workspaceId: string) => boolean) | null = null;
  setAgentsAtWork(read: (workspaceId: string) => boolean): void {
    this.agentsAtWork = read;
  }
  private async withDesignDirectoryChange<T>(
    workspaceId: string,
    run: (workspace: Workspace) => Promise<T>,
  ): Promise<T> {
    const workspace = this.resolveDesignWorkspaceRecord(workspaceId, false);
    // The repository's own folder keeps its choice in the settings every
    // workspace of the repository inherits, and Design does not open there.
    if (nodePath.resolve(workspace.path) === nodePath.resolve(workspace.repoRoot))
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: "Design folders are changed in a workspace, not in the repository's own folder.",
        remediation: "Open Design in a workspace of this repository.",
      });
    await assertDesignCheckoutReadable(workspace.path);
    return withDesignWorkspaceMutation(workspace.path, () =>
      this.withDesignTerritoryTransition(
        [{ workspaceId: workspace.id, designDirectory: nodePath.join(workspace.path, ...designDirectoryNameFor(workspace.path).split("/")) }],
        async () => {
          await unfenceDesignDirectory(workspace.path);
          return run(workspace);
        },
      ),
    );
  }
  setDesignProtocolCapabilityProvider(
    fn: (workspaceId: string) => string,
  ): void {
    this.designProtocolCapabilityProvider = fn;
  }
  /** Why the gateway isn't running when it should be (start failure) — for the
   *  "Gateway unavailable" status. null = healthy / not expected. */
  private gatewayErrorAccessor: (() => string | null) | null = null;
  setGatewayErrorAccessor(fn: () => string | null): void {
    this.gatewayErrorAccessor = fn;
  }
  /** Stores a static auth-header secret for an auth:"header" gateway backend in
   *  the engine vault (never settings/renderer) + reconnects it. Wired by the
   *  engine; driven by the LOCAL-ONLY mcp.gateway.setHeaderSecret op. */
  private gatewayHeaderSecretSetter:
    | ((url: string, headerName: string, value: string) => void)
    | null = null;
  setGatewayHeaderSecretSetter(
    fn: (url: string, headerName: string, value: string) => void,
  ): void {
    this.gatewayHeaderSecretSetter = fn;
  }
  private gatewayOAuthSecretSetter: ((url: string, clientId: string, value: string) => void) | null = null;
  setGatewayOAuthSecretSetter(fn: (url: string, clientId: string, value: string) => void): void {
    this.gatewayOAuthSecretSetter = fn;
  }
  /** Starts (or restarts) a contained background setup PTY. Wired by the
   *  engine (which owns the PtyService + SetupManager); managed workspaces are
   *  available to qualified local/cloud clients. `target` carries the cwd/repo
   *  for a LOCAL-ONLY ROWLESS run (the trunk / "main" synthetic workspace); a
   *  real workspace omits it and SetupManager resolves everything from the row. */
  private setupRunner:
    | ((
        workspaceId: string,
        command: string,
        target?: SetupTarget,
        setupRestoreId?: string,
      ) => void | Promise<void>)
    | null = null;
  setSetupRunner(
    fn: (
      workspaceId: string,
      command: string,
      target?: SetupTarget,
      setupRestoreId?: string,
    ) => void | Promise<void>,
  ): void {
    this.setupRunner = fn;
  }

  readonly pendingSetup = new Map<string, PendingSetup>();

  /** Counts a run as pending until the returned function is called: `command` for the one after creation, `cwd` for one by hand. */
  holdSetup(workspaceId: string, run: { command: string | null } | { cwd: string }): () => void {
    const pending: PendingSetup = this.pendingSetup.get(workspaceId) ?? { requests: 0 };
    this.pendingSetup.set(workspaceId, pending);
    if ("cwd" in run) {
      pending.requests++;
      pending.cwd = run.cwd;
    } else pending.automatic = run;
    return () => {
      if ("cwd" in run) pending.requests--;
      else pending.automatic = undefined;
      if (!pending.requests && !pending.automatic) this.pendingSetup.delete(workspaceId);
    };
  }

  /** The engine's post-create submodule step (never rejects). Injected like
   *  the setup runner so create-from-branch shares the workspace.create order:
   *  submodules, then setup. */
  private submoduleFetcher: ((workspaceId: string) => Promise<void>) | null =
    null;
  setSubmoduleFetcher(fn: (workspaceId: string) => Promise<void>): void {
    this.submoduleFetcher = fn;
  }
  /** Boundary used by non-PTY repository hooks (currently archive cleanup).
   * Kept engine-injected so the Git module never constructs a weaker backend
   * or silently falls back to an ordinary host shell. */
  private repoTaskBoundaryFactory: RepoTaskBoundaryFactory | null = null;
  setRepoTaskBoundaryFactory(factory: RepoTaskBoundaryFactory): void {
    this.repoTaskBoundaryFactory = factory;
  }
  /** Stops a live setup run (records "stopped", not "failed"). Wired by the
   *  engine; driven by the LOCAL-ONLY workspace.stopSetup op. */
  private setupStopper: ((workspaceId: string) => void) | null = null;
  setSetupStopper(fn: (workspaceId: string) => void): void {
    this.setupStopper = fn;
  }
  private workspaceArchiveInUse: (workspaceId: string, root: string) => boolean = () => true;
  setWorkspaceArchiveInUse(check: (workspaceId: string, root: string) => boolean): void {
    this.workspaceArchiveInUse = check;
  }
  /** Kills every engine-owned process still working inside a workspace's
   *  worktree — the running setup PTY, live run-action PTYs, and shell
   *  terminals cwd'd under the folder. Wired by the engine; called BEFORE
   *  archive/delete removes the worktree, because a live `npm install` (or
   *  any busy child) recreates directories mid-removal and leaves a
   *  half-resurrected folder behind. */
  private workspaceProcessReaper:
    | ((workspaceId: string, worktreePath: string, mode: WorkspaceCleanupMode) => Promise<void>)
    | null = null;
  setWorkspaceProcessReaper(
    fn: (workspaceId: string, worktreePath: string, mode: WorkspaceCleanupMode) => Promise<void>,
  ): void {
    this.workspaceProcessReaper = fn;
  }
  setDesignTerritoryTransitioner(
    fn: (
      targets: readonly DesignTerritoryTransitionTarget[],
      mutation: () => Promise<unknown>,
    ) => Promise<unknown>,
  ): void {
    this.designTerritoryTransitioner = fn;
  }

  /** A Design identity change is serialized with the engine so affected
   * scoped Design capabilities can be retired before the new pointer is
   * published. Native Code processes are not part of this handoff. Unit-level
   * service users without agent tools may leave the hook unwired. */
  private async withDesignTerritoryTransition<T>(
    targets: readonly DesignTerritoryTransitionTarget[],
    mutation: () => Promise<T>,
  ): Promise<T> {
    if (!this.designTerritoryTransitioner) return mutation();
    return (await this.designTerritoryTransitioner(targets, mutation)) as T;
  }

  /** Retires the engine's exact recursive filesystem subscription before a
   * managed checkout is moved for archive/delete. The returned release lets a
   * failed lifecycle operation make a still-live checkout observable again. */
  private workspaceCheckoutWatchSuspender:
    | ((
        workspaceId: string,
        worktreePath: string,
      ) => Promise<{ resume(): void; retire(): void }>)
    | null = null;
  setWorkspaceCheckoutWatchSuspender(
    fn: (
      workspaceId: string,
      worktreePath: string,
    ) => Promise<{ resume(): void; retire(): void }>,
  ): void {
    this.workspaceCheckoutWatchSuspender = fn;
  }
  /** Reads the live setup buffer/state for the Setup tab. Wired by the engine;
   *  driven by the LOCAL-ONLY workspace.setupInfo op. */
  private setupInfoGetter: ((workspaceId: string) => SetupInfo) | null = null;
  setSetupInfoGetter(fn: (workspaceId: string) => SetupInfo): void {
    this.setupInfoGetter = fn;
  }
  private setupActivityGetter: (() => boolean) | null = null;
  setSetupActivityGetter(fn: () => boolean): void {
    this.setupActivityGetter = fn;
  }
  private runActivityGetter: (() => boolean) | null = null;
  setRunActivityGetter(fn: () => boolean): void {
    this.runActivityGetter = fn;
  }
  /** Starts a run-action PTY (RunManager). Wired by the engine; driven by the
   *  LOCAL-ONLY workspace.startRun op. */
  private runStarter: ((args: RunStartArgs) => Promise<RunStartResult>) | null =
    null;
  setRunStarter(fn: (args: RunStartArgs) => Promise<RunStartResult>): void {
    this.runStarter = fn;
  }
  /** Stops a live run (records "stopped", not "failed"). Wired by the engine;
   *  driven by the LOCAL-ONLY workspace.stopRun op. */
  private runStopper:
    | ((sessionId: string, expectedWorkspaceId?: string) => void)
    | null = null;
  setRunStopper(
    fn: (sessionId: string, expectedWorkspaceId?: string) => void,
  ): void {
    this.runStopper = fn;
  }
  /** Reads run-action statuses (live + durable). Wired by the engine; driven
   *  by the LOCAL-ONLY workspace.runInfo op. */
  private runInfoGetter:
    | ((
        sessionIds: string[],
        workspaceId: string | null,
      ) => Record<string, RunActionStatus>)
    | null = null;
  setRunInfoGetter(
    fn: (
      sessionIds: string[],
      workspaceId: string | null,
    ) => Record<string, RunActionStatus>,
  ): void {
    this.runInfoGetter = fn;
  }
  /** Reads one run's buffered output for the terminal's fast-exit replay (a run
   *  that exited before the renderer could attach — its live PTY mirror is
   *  gone). Wired by the engine; driven by the LOCAL-ONLY workspace.runLog op. */
  private runLogGetter:
    | ((
        sessionId: string,
        expectedWorkspaceId?: string,
      ) => { log: string; truncated: boolean })
    | null = null;
  setRunLogGetter(
    fn: (
      sessionId: string,
      expectedWorkspaceId?: string,
    ) => { log: string; truncated: boolean },
  ): void {
    this.runLogGetter = fn;
  }
  /** Resolve + kick off a workspace's contained background setup PTY. Used by
   *  workspace.rerunSetup and create-from-branch so dependency setup is
   *  explicit for an existing workspace and automatic only for a newly created
   *  checkout.
   *  Returns whether a setup command was found + started; no-op (false) when the
   *  repo has no setup configured or the runner isn't wired (e.g. unit tests).
   *  Waits only for admission + PTY spawn; the setup command itself continues
   *  in the background. This keeps the rerun acknowledgement aligned with the
   *  first observable `running` snapshot without holding the RPC until setup
   *  completes. */
  private assertWorkspaceProcessStartAllowed(ws: Workspace): void {
    const lifecycle = getWorkspaceLifecycleStatus(ws.id);
    const unavailable =
      ws.archivedAt != null ||
      lifecycle.active ||
      lifecycle.operation != null ||
      !fs.existsSync(ws.path);
    if (!unavailable) return;
    throw new GitError({
      code: "VALIDATION_FAILED",
      message:
        ws.archivedAt != null
          ? "This workspace is archived."
          : lifecycle.operation != null
            ? `This workspace is currently in a ${lifecycle.operation} operation.`
            : "This workspace's checkout is not available.",
      remediation:
        "Wait for the workspace operation to finish, then try again.",
      context: { workspaceId: ws.id },
    });
  }

  private readonly restoreSetupStarts = new Set<string>();

  wasRestoredSinceCreation(id: string): boolean {
    // The archive head outlives the offer, which a manual setup can already have consumed.
    return !!getWorkspaceMeta(id, SETUP_RESTORE_KEY) || !!getWorkspaceById(id)?.archivedHead;
  }

  private async triggerWorkspaceSetup(ws: Workspace, { setupRestoreId, onCreate }: { setupRestoreId?: string; onCreate?: true } = {}): Promise<boolean> {
    this.assertWorkspaceProcessStartAllowed(ws);
    const options = {
      repoRoot: ws.repoRoot,
      inlineCommand: resolveRepoScript(ws.path, "setup") || undefined,
      allowAutoSetup: true,
    };
    if (setupRestoreId && !await resolveRepositorySetupCommand(options)) return false;
    const command = await resolveSetupCommand(options);
    if (!command) return false;
    // Command resolution may stat files and build a login-shell environment.
    // Re-check after that await, immediately before the engine registers the
    // tracked SetupManager start.
    this.assertWorkspaceProcessStartAllowed(ws);
    if (onCreate && this.wasRestoredSinceCreation(ws.id)) return false;
    if (setupRestoreId) {
      const current = getWorkspaceById(ws.id);
      if (!current || current.archivedAt != null || current.setupState != null ||
          current.path !== ws.path || getWorkspaceMeta(ws.id, SETUP_RESTORE_KEY) !== setupRestoreId) return false;
      await this.setupRunner?.(ws.id, command, undefined, setupRestoreId);
    } else await this.setupRunner?.(ws.id, command);
    return true;
  }
  /** Same, for the trunk / "main" — the renderer's synthetic `local:<repoSlug>`
   *  workspace, which has NO row. The setup command runs in the repo root
   *  itself via an explicit SetupTarget, so main shares the worktrees' status
   *  language (running / passed / failed / stopped). LOCAL-ONLY callers. */
  private async triggerLocalMainSetup(
    workspaceId: string,
    repoRoot: string,
  ): Promise<boolean> {
    const command = await resolveSetupCommand({
      repoRoot,
      inlineCommand: resolveRepoScript(repoRoot, "setup") || undefined,
      allowAutoSetup: true,
    });
    if (!command) return false;
    await this.setupRunner?.(workspaceId, command, {
      cwd: repoRoot,
      repoRoot,
      baseBranch: "",
    });
    return true;
  }
  private async gatewayForScope(params: Params = {}, remote = false): Promise<McpGateway | null> {
    const root = optStr(params, "repoRoot");
    if (root) this.assertSettingsRepoRoot(root, remote);
    return this.gatewayAccessor?.(root ? personalRepoRoot(root) : undefined) ?? null;
  }

  isWriteOp(op: string): boolean {
    return WRITE_OPS.has(op) || op === "design.initialize";
  }

  /** Resolve the managed workspace whose checkout/refs an operation may mutate.
   * Public so the engine can retain the operation promise in the same barrier
   * archive/delete drains before snapshot/removal. Rowless local-main targets
   * are returned too but harmless: no workspace lifecycle ever reaps them. */
  lifecycleMutationWorkspaceId(op: string, params: Params = {}): string | null {
    // A fork reads the whole checkout it copies, which must not be archived meanwhile.
    if (op === "workspace.create") return optStr((params.fork ?? {}) as Params, "workspaceId") ?? null;
    if (!LIFECYCLE_GATED_WORKSPACE_OPS.has(op)) return null;
    if (
      op === "turns.reset" ||
      op === "messages.window" ||
      op === "messages.windowOlder"
    ) {
      const chatId = optStr(params, "chatId");
      const location = chatId ? getChatLocation(chatId) : null;
      return location
        ? this.workspaceIdForCwd(
            location.workspaceId ?? location.folder ?? undefined,
          )
        : null;
    }
    if (op === "turns.undoReset") {
      const resetId = optStr(params, "resetId");
      const record = resetId ? getResetUndo(resetId) : null;
      return record?.folder ? this.workspaceIdForCwd(record.folder) : null;
    }
    return optStr(params, "workspaceId") ?? null;
  }

  /** True when `op` is a read a RELAY client is allowed to invoke (the
   *  deny-by-default remote-read allowlist). Reads outside this set are refused
   *  for remote clients. Local clients are never gated by this. */
  remoteReadable(op: string): boolean {
    return REMOTE_READABLE.has(op);
  }

  /** The full deny-by-default gate for a RELAY client: an op is permitted only
   *  if it's a known repo write (then restriction-gated separately), an allowed
   *  remote read, or an allowed chat/transcript metadata mutation. Anything else
   *  (incl. an unknown/future op) is refused — a remote client can never reach a
   *  handler that wasn't explicitly opened to it. Local clients bypass this. */
  isRemoteAllowed(op: string): boolean {
    return (
      WRITE_OPS.has(op) ||
      REMOTE_READABLE.has(op) ||
      REMOTE_METADATA_OPS.has(op)
    );
  }

  /** Every repo root whose settings files the engine should watch: the
   *  engine's own root + every opened project. Re-evaluated per watcher tick
   *  so newly opened repos are picked up live. */
  settingsRepoRoots(): string[] {
    const roots = new Set<string>([this.root]);
    try {
      for (const workspace of listWorkspaces({ archived: false }))
        roots.add(workspace.path);
      for (const p of listProjects(listWorkspaces({}))) {
        if (p.repoRoot) roots.add(p.repoRoot);
      }
    } catch {
      /* DB briefly unavailable — watch what we have */
    }
    return Array.from(roots);
  }

  /** Working-tree roots to observe for terminal/agent file and git activity:
   *  every live worktree path (agents + the terminal write there) plus every
   *  repo root (the editable "Local main" trunk). Re-evaluated per watcher tick
   *  so newly created worktrees are subscribed without an engine restart. */
  gitWatchTargets(): Array<{ root: string; workspaceId: string | null }> {
    const targets = new Map<
      string,
      { root: string; workspaceId: string | null }
    >();
    // Let a transient DB failure propagate to git/watch.ts. Its readTargets()
    // treats that as "keep the prior subscriptions"; swallowing it into []
    // here would incorrectly unwatch every repo until the next poll.
    // Archived worktrees cannot back an active File/Source panel; excluding
    // them keeps the recursive watcher set bounded as History grows.
    const all = listWorkspaces({ archived: false });
    for (const w of all) {
      if (w.path && w.present !== false) {
        targets.set(w.path, { root: w.path, workspaceId: w.id });
      }
    }
    // Read-only hot-path query: unlike listProjects(all), this does not run the
    // workspace→repo seeding transaction once per watcher tick.
    for (const repoRoot of listKnownRepoRoots()) {
      if (!targets.has(repoRoot)) {
        // A repo root has no globally unique workspace row. Keep it watchable,
        // but mark it coarse rather than leaking the host path to remote peers.
        targets.set(repoRoot, { root: repoRoot, workspaceId: null });
      }
    }
    return Array.from(targets.values());
  }

  /** Also forgets the apps and simulators this chat was allowed to use. */
  private async releaseChatTools(chatId: string, workspaceId: string | null | undefined): Promise<void> {
    if (!workspaceId) return;
    const owner: ComputerUseOwner = {
      workspaceId: workspaceId as ComputerUseOwner["workspaceId"],
      conversationId: chatId as ComputerUseOwner["conversationId"],
    };
    await Promise.all([
      releaseZerosBrowserConversation(workspaceId, chatId).catch(() => false),
      releaseZerosComputerUse(owner, "retire").catch(() => false),
      releaseZerosDeviceUse(owner, "retire").catch(() => false),
    ]);
  }

  /** Stop the agents of these chats and hold back new ones until `run` is through. When one cannot be stopped,
   *  `run` does not start. */
  private async withChatsStopped<T>(
    chatIds: readonly string[],
    barrier: ConversationBarrier | undefined,
    run: () => T | Promise<T>,
  ): Promise<T> {
    let release!: () => void;
    const finished = new Promise<void>((resolve) => { release = resolve; });
    const held: Promise<void>[] = [];
    try {
      await Promise.all(chatIds.map(async (id) => {
        if (barrier) await new Promise<void>((stopped, failed) => {
          held.push(barrier(id, async (retire) => {
            await retire();
            stopped();
            await finished;
          }).catch(failed));
        });
        await this.releaseChatTools(id, getChatLocation(id)?.workspaceId);
      }));
      return await run();
    } finally {
      release();
      await Promise.all(held);
    }
  }

  /** The same for the chats that `select` finds. One that comes while others are stopped is stopped too: `run` gets the
   *  chats of the same moment, none of them with an agent. */
  private async withSelectedChatsStopped<T>(
    select: () => ChatErasure[],
    barrier: ConversationBarrier | undefined,
    run: (chats: ChatErasure[]) => T,
  ): Promise<T> {
    const stopped = new Set<string>();
    const next = (): T | Promise<T> => {
      const chats = select(), others = chats.map((chat) => chat.chatId).filter((id) => !stopped.has(id));
      if (others.length === 0) return run(chats);
      for (const id of others) stopped.add(id);
      return this.withChatsStopped(others, barrier, next);
    };
    return next();
  }

  /** The folders of the repositories that are being removed with their chats. */
  private readonly removedFolders = new Set<readonly string[]>();

  /** No agent may start there. A workspace that is being deleted is refused by its lifecycle. */
  isBeingRemoved(folderOf: () => string | undefined): boolean {
    if (this.removedFolders.size === 0) return false;
    const folder = folderOf();
    return !!folder && [...this.removedFolders].some((folders) => isRepositoryFolder(folder, folders));
  }

  /** Clamp a settings op's repo target: a REMOTE client may only address a
   *  repository the owner already opened (mirrors workspace.create's clamp;
   *  never an arbitrary host path); the local desktop is the trusted operator
   *  on its own machine. The engine's own root always counts as known. */
  private assertSettingsRepoRoot(repoRoot: string, remote: boolean): void {
    if (!remote) return;
    const norm = WorkspaceService.normalizeFolder(repoRoot);
    if (norm === WorkspaceService.normalizeFolder(this.root)) return;
    if (!isKnownRepoRoot(repoRoot)) {
      throw new GitError({
        code: "WORKSPACE_NOT_FOUND",
        message:
          "That repository isn't open in Zeros — open the folder first, then edit its settings.",
      });
    }
  }

  /** Run a settings op, mapping its module-local error type onto the
   *  GitError shape the WORKSPACE_ERROR envelope already carries. */
  private settingsOp<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof SettingsOpError) {
        throw new GitError({ code: err.code, message: err.message });
      }
      throw err;
    }
  }

  /** Resolve a workspaceId to a folder for file ops. Throws GitError for an
   *  unknown id (never trusts a client-supplied path). Public so the engine
   *  can reuse the SAME server-side resolution to clamp a remote agent
   *  session's cwd to a managed workspace instead of
   *  trusting a raw client-supplied path. */
  resolveCwd(workspaceId: string): string {
    if (workspaceId === LOCAL_MAIN_WORKSPACE_ID) return this.root;
    return getWorkspace(workspaceId).path; // throws GitError WORKSPACE_NOT_FOUND
  }

  /** Resolve a file-READ cwd. Like resolveCwd, but for a LOCAL desktop client it
   *  also accepts a registered repo ROOT path — the read-only "Local main" trunk,
   *  which has no workspace row and isn't the engine's own root. Gated by
   *  isKnownRepoRoot so only repos the owner opened are reachable (mirrors the
   *  read-only git-op trunk resolution). A REMOTE client gets the strict
   *  resolveCwd (it addresses workspaces by opaque id, never a raw host path), so
   *  this widens local Files parity without granting a remote client any new path. */
  resolveReadCwd(workspaceId: string, remote: boolean): string {
    try {
      return this.resolveCwd(workspaceId);
    } catch (err) {
      if (!remote && isKnownRepoRoot(workspaceId)) return workspaceId;
      throw err;
    }
  }

  /** Bind product review tools to the most-specific registered owner. Opened
   * repository roots are valid local owners even without a workspaces row. */
  private codeReviewOwnerForCwd(cwd: string): string | null {
    const folder = WorkspaceService.normalizeFolder(cwd);
    const owners = [
      ...listWorkspaces({}).map((workspace) => ({ id: workspace.id, path: workspace.path })),
      { id: LOCAL_MAIN_WORKSPACE_ID, path: this.root },
      ...listKnownRepoRoots().map((root) => ({ id: root, path: root })),
    ];
    return owners.filter((owner) => {
      const root = WorkspaceService.normalizeFolder(owner.path);
      return folder === root || folder.startsWith(`${root}/`);
    }).sort((a, b) => b.path.length - a.path.length)[0]?.id ?? null;
  }

  codeReviewOwnerRoots(): readonly string[] {
    return [this.root, ...listWorkspaces({}).map((workspace) => workspace.path), ...listKnownRepoRoots()];
  }

  codeReviewAgentScope(input: { cwd: string; workspaceId?: string; signal: AbortSignal }): CodeReviewAgentScope | null {
    input.signal.throwIfAborted();
    const workspaceId = this.codeReviewOwnerForCwd(input.cwd);
    if (!workspaceId) return null;
    const workspace = getWorkspaceById(workspaceId);
    if (workspace && (workspace.archivedAt != null || workspace.placement === "cloud")) return null;
    const workspacePath = this.resolveReadCwd(workspaceId, false);
    // An admitted raw repository root may be a compatibility alias of the
    // same owner, but never an unrelated or more-specific workspace.
    if (input.workspaceId && input.workspaceId !== workspaceId) {
      try { if (this.resolveReadCwd(input.workspaceId, false) !== workspacePath) return null; }
      catch { return null; }
    }
    let root: string;
    let cwd: string;
    try { root = fs.realpathSync(workspacePath); cwd = fs.realpathSync(input.cwd); }
    catch { return null; }
    if (cwd !== root && !cwd.startsWith(`${root}${nodePath.sep}`)) return null;
    const ownerSnapshot = (value: Workspace | null) => value ? JSON.stringify([
      value.path, value.repoRoot, value.archivedAt, value.placement, value.organizationId,
    ]) : null;
    const snapshot = ownerSnapshot(workspace);
    return {
      workspaceId, workspacePath,
      assertCurrent: () => {
        input.signal.throwIfAborted();
        let current = false;
        try {
          current = this.codeReviewOwnerForCwd(input.cwd) === workspaceId &&
            this.resolveReadCwd(workspaceId, false) === workspacePath &&
            ownerSnapshot(getWorkspaceById(workspaceId)) === snapshot &&
            fs.realpathSync(workspacePath) === root && fs.realpathSync(input.cwd) === cwd;
        } catch { /* Fail closed after removal, relocation, or a path swap. */ }
        if (!current) throw new CodeReviewError("CODE_REVIEW_AUTHORITY_REJECTED", "The workspace owning these review tools changed. Reopen the conversation.");
      },
    };
  }

  /** Tools are scoped again by the gateway to the exact live execution/cwd.
   * Local chats include worktree subdirectories and plain folders, so their
   * cwd is not a workspace database id. This grants no generic filesystem read.
   * Remote callers continue to address only authorized opaque workspace ids. */
  private resolveSessionToolCwd(workspaceId: string, remote: boolean): string {
    if (!remote && nodePath.isAbsolute(workspaceId))
      return nodePath.resolve(workspaceId);
    return this.resolveReadCwd(workspaceId, remote);
  }

  /** Engine lifecycle classification shares Git's exact patch parser with the
   * eventual hunk mutation. Keeping this on the service avoids a second,
   * weaker header parser at the admission boundary. */
  inspectGitApplyPatchPaths(
    workspaceId: string,
    patch: string,
  ): Promise<string[]> {
    return inspectApplyPatchPaths({ workspaceId, patch });
  }

  /** Resolve the semantic workspace owner without trusting a caller path. */
  designAgentWorkspace(workspaceId: string): Workspace | null {
    const workspace = workspaceId === LOCAL_MAIN_WORKSPACE_ID
      ? this.localMainEntry()
      : getWorkspaceById(workspaceId);
    if (!workspace || workspace.archivedAt != null) return null;
    return workspace.path === this.resolveReadCwd(workspaceId, false) ? workspace : null;
  }

  private resolveDesignWorkspaceRecord(
    workspaceId: string,
    remote: boolean,
  ): Workspace {
    if (remote) {
      throw new GitError({
        code: "REMOTE_RESTRICTED",
        message: "Design workspaces are available only in the desktop app.",
      });
    }
    const cwd = this.resolveReadCwd(workspaceId, remote);
    const workspace = getWorkspaceById(workspaceId);
    if (!workspace || workspace.path !== cwd) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: "This workspace does not have an initialized design document.",
      });
    }
    return workspace;
  }

  /** Resolve the trusted Design surface's document independently of tab or
   * legacy presentation. Agent tool admission remains a separate boundary. */
  private resolveDesignWorkspace(
    workspaceId: string,
    remote: boolean,
  ): Workspace {
    const workspace = this.resolveDesignWorkspaceRecord(workspaceId, remote);
    if (
      !fs.existsSync(
        nodePath.join(
          workspace.path,
          ...designDirectoryNameFor(workspace.path).split("/"),
        ),
      )
    ) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message:
          "This workspace does not have an initialized Design document.",
        remediation:
          "Open the Design tab and create or select a Design directory.",
      });
    }
    return workspace;
  }

  /** Reads never heal authored files. Initialization and semantic mutations
   * own writes; changing tabs cannot change the result or grant authority. */
  private async withDesignReadWorkspace<T>(
    workspaceId: string,
    remote: boolean,
    read: (target: DesignReadWorkspace) => Promise<T>,
  ): Promise<T> {
    const workspace = this.resolveDesignWorkspaceRecord(workspaceId, remote);
    await assertDesignCheckoutReadable(workspace.path);
    const pointer = await resolveDesignDirectoryPointerState({
      repoRoot: workspace.repoRoot,
      workspacePath: workspace.path,
    });
    if (!pointer.valid) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message:
          "The configured Design directory is not a safe repo-relative path.",
      });
    }
    const registered = designDirectoryNameFor(workspace.path);
    const hasLiveMarker = (directory: string) =>
      fs.existsSync(designDocumentMetadataPath(workspace.path, directory));
    // A live selected document wins over discovery below. Local snapshot and
    // Foundation reads need only re-read that document, not walk every other
    // directory in the repository. Explicit listing/selection still discovers
    // new documents; cloud keeps its current admission sequence.
    const selectedLocalDirectory = workspace.placement !== "cloud"
      ? pointer.configured && hasLiveMarker(pointer.directory) ? pointer.directory
        : hasLiveMarker(registered) ? registered : null
      : null;
    const discovered = selectedLocalDirectory ? [] : await openableDesignDirectories(workspace.path);
    const designDirectory =
      selectedLocalDirectory ?? (pointer.configured && hasLiveMarker(pointer.directory)
        ? pointer.directory
        : hasLiveMarker(registered)
          ? registered
          : discovered.length === 1
            ? discovered[0]!
            : null);
    if (!designDirectory) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message:
          discovered.length > 1
            ? "Several Design documents exist and no active Design directory is selected."
            : "This workspace does not have an initialized design document.",
        ...(discovered.length > 1
          ? {
              remediation:
                "Choose the active Design directory in repository settings.",
            }
          : {}),
      });
    }
    const liveDirectory = nodePath.join(
      workspace.path,
      ...designDirectory.split("/"),
    );
    if (!fs.existsSync(liveDirectory)) {
      throw new GitError({
        code: "VALIDATION_FAILED",
        message: "This workspace does not have a readable Design document.",
        remediation: "Restore or initialize the active Design document.",
      });
    }
    rememberDesignDirectories(workspace.path);
    return withDesignDirectoryNameLease(workspace.path, designDirectory, () =>
      read({
        workspace,
        root: workspace.path,
        writeBack: false,
        designDirectory,
      }),
    );
  }

  /** Local custom-protocol entry point after the engine validates its capability. */
  async readDesignProtocolResource(
    workspaceId: string,
    input: import("../design/protocol-resource").DesignProtocolResourceInput,
  ): Promise<DesignProtocolResource | null> {
    try {
      // Snapshot and frame reads resolve the active directory in a scoped
      // lease, including on a cold engine and while Code view is selected.
      // The native canvas must read that same draft instead of the registry's
      // legacy default. This read never performs Design healing writes.
      return await this.withDesignReadWorkspace(
        workspaceId,
        false,
        ({ root }) => readDesignResource(root, input),
      );
    } catch (error) {
      if (
        error instanceof GitError &&
        (error.code === "WORKSPACE_NOT_FOUND" ||
          error.code === "VALIDATION_FAILED")
      ) {
        return null;
      }
      throw error;
    }
  }

  private async readDesignSnapshot(
    workspace: Workspace,
    remote: boolean,
    options: {
      root?: string;
      writeBack?: boolean;
      designDirectory?: string;
      hostLocalResources?: boolean;
      /** Mutation replies must not share a read admitted before their write. */
      fresh?: boolean;
      affectedFrames?: string[];
      knownPages?: DesignPageHashes;
      insideMutation?: boolean;
      includeComponentIdentity?: boolean;
    } = {},
  ) {
    const root = options.root ?? workspace.path;
    const writeBack = options.writeBack ?? false;
    const designDirectory =
      options.designDirectory ?? designDirectoryNameFor(workspace.path);
    const hostLocalResources = options.hostLocalResources ?? !remote;
    // Restore keeps a workspace id but may adapt its checkout path. Include
    // that semantic owner in the flight key so an overlapping pre-archive read
    // can never satisfy the restored workspace from the old filesystem root.
    // The resolved directory is equally load-bearing: two concurrent leases
    // can point synchronous document readers at different Design documents
    // under the same workspace root.
    const key = `${workspace.id}\u0000${nodePath.resolve(root)}\u0000${writeBack ? "write" : "read"}\u0000${designDirectory}\u0000${hostLocalResources ? "host-resources" : "bridge-resources"}${options.includeComponentIdentity ? "\u0000component-identity" : ""}${options.affectedFrames ? `\u0000${JSON.stringify([options.affectedFrames, options.knownPages ?? null])}` : ""}`;
    const epoch = designSnapshotReadEpoch(root);
    const current = this.designSnapshotFlights.get(key);
    if (current && !options.fresh && this.joinsDesignSnapshotFlight(current, epoch))
      return current;
    const request = (async () => {
      const snapshot = options.affectedFrames && hostLocalResources && !remote
        ? await readDesignMutationSnapshot(root, options.affectedFrames, options.knownPages, { insideMutation: options.insideMutation, includeComponentIdentity: options.includeComponentIdentity })
        : await readDesignWorkspaceSnapshot(root, { writeBack, includeComponentIdentity: options.includeComponentIdentity });
      // The directory this desktop's canvas shows, for prompt change polling.
      if (!remote) noteDesignSnapshotDirectory(root, designDirectory);
      return {
        ...snapshot,
        directoryId: designDirectoryEntry(root, designDirectory)?.id,
        directory: designDirectory,
        lint: { ...snapshot.lint, workspacePath: nodePath.resolve(root) },
        protocolCapability: hostLocalResources
          ? (this.designProtocolCapabilityProvider?.(workspace.id) ?? null)
          : null,
      };
    })();
    this.designSnapshotFlightEpochs.set(request, epoch);
    this.designSnapshotFlights.set(key, request);
    try {
      return await request;
    } finally {
      if (Object.is(this.designSnapshotFlights.get(key), request)) {
        this.designSnapshotFlights.delete(key);
      }
    }
  }

  /** Share an in-flight snapshot only within the fence epoch it started in. */
  private joinsDesignSnapshotFlight(flight: Promise<unknown>, epoch: string): boolean {
    const started = this.designSnapshotFlightEpochs.get(flight);
    return started === undefined || started === epoch;
  }

  private async readDesignSnapshotRequest(
    workspaceId: string,
    remote: boolean,
    hostLocalResources: boolean,
    includeComponentIdentity = false,
  ): Promise<DesignWorkspaceSnapshot & { protocolCapability: string | null }> {
    const workspace = this.resolveDesignWorkspaceRecord(workspaceId, remote);
    const key = `${workspace.id}\u0000${nodePath.resolve(workspace.path)}\u0000read\u0000${designDirectoryNameFor(workspace.path)}\u0000${
      hostLocalResources ? "host-resources" : "bridge-resources"
    }${includeComponentIdentity ? "\u0000component-identity" : ""}`;
    const epoch = designSnapshotReadEpoch(workspace.path);
    const current = this.designSnapshotRequestFlights.get(key);
    if (current && this.joinsDesignSnapshotFlight(current, epoch)) return current;
    const request = this.withDesignReadWorkspace(
      workspaceId,
      remote,
      ({ workspace: target, root, writeBack, designDirectory }) =>
        this.readDesignSnapshot(target, remote, {
          root,
          writeBack,
          designDirectory,
          hostLocalResources,
          includeComponentIdentity,
        }),
    );
    this.designSnapshotFlightEpochs.set(request, epoch);
    this.designSnapshotRequestFlights.set(key, request);
    try {
      return await request;
    } finally {
      if (Object.is(this.designSnapshotRequestFlights.get(key), request)) {
        this.designSnapshotRequestFlights.delete(key);
      }
    }
  }

  retireDesignCatalog(connectionId: string): void {
    this.catalogReader.retire(connectionId);
    this.previewJobs.retire(connectionId);
  }

  stopDesignPreviews(): Promise<void> { return this.previewJobs.stop(); }
  retireUnauthorizedDesignPreviews(): void { this.previewJobs.retireUnauthorized(); }

  private readDesignCatalog(input: DesignCatalogRead, remote: boolean, admission: DesignCatalogAdmission) {
    const owner = (workspace: Workspace): DesignCatalogOwner => ({ workspaceId: workspace.id, directoryId: input.directoryId,
      placement: "local", organizationId: workspace.organizationId ?? null });
    return this.catalogReader.read(input, admission, {
      open: () => this.withDesignReadWorkspace(input.workspaceId, remote, async ({ workspace, root, designDirectory }) => {
        const metadata = await readDesignCatalogMetadata(root, designDirectory);
        if (metadata.directoryId !== input.directoryId) throw new DesignCatalogError("stale");
        return { ...metadata, owner: owner(workspace) };
      }),
      validate: snapshot => this.withDesignReadWorkspace(input.workspaceId, remote, async ({ workspace, root, designDirectory }) => {
        const current = inspectDesignCatalog(root, designDirectory);
        return current.layout.manifest.id === input.directoryId && current.binding === snapshot.binding &&
          current.revision === snapshot.revision && JSON.stringify(owner(workspace)) === JSON.stringify(snapshot.owner);
      }),
    });
  }

  /** Canonicalize a pty/agent cwd token to its managed workspace id. The token
   *  may be a workspace ID (the web's opaque form) OR a real host PATH — the
   *  relaxed redaction sends real paths to trusted devices, and the desktop
   *  ALWAYS sends a path (chat.folder). Returns the id, LOCAL_MAIN_WORKSPACE_ID
   *  for the primary checkout, or null for an unmanaged folder. Lets the engine
   *  gate + scope a SHARED terminal by the per-workspace restriction list
   *  regardless of which form the client sent (the fix for the registry storing
   *  a raw path that never matched the restricted-id set). */
  workspaceIdForCwd(cwdOrId: string | undefined): string | null {
    if (!cwdOrId) return null;
    if (cwdOrId === LOCAL_MAIN_WORKSPACE_ID) return LOCAL_MAIN_WORKSPACE_ID;
    // A known workspace id? (getWorkspace throws for a path / unknown id.)
    try {
      getWorkspace(cwdOrId);
      return cwdOrId;
    } catch {
      /* not an id — resolve as a real path below */
    }
    const f = WorkspaceService.normalizeFolder(cwdOrId);
    const root = WorkspaceService.normalizeFolder(this.root);
    // Resolve a managed workspace before falling back to local-main. This is
    // load-bearing for a separately registered, more-specific owner nested
    // below the engine root: lifecycle cleanup must never cross that boundary.
    // The mapping itself chooses the longest matching workspace path.
    // Use the SAME folder→id mapping the
    // chat restrictions use for managed folders. Process/session inputs under no
    // workspace return null without deriving an external-folder identity.
    // An unreadable state DB degrades to the containment answer below rather
    // than throwing — callers here are gates and cleanup paths, and the old
    // root-first order never surfaced a DB error to them.
    let mapped: string | null = null;
    try {
      mapped = this.managedWorkspaceTokenForFolder(cwdOrId, listWorkspaces({}));
    } catch {
      mapped = null;
    }
    if (mapped === LOCAL_MAIN_WORKSPACE_ID) return LOCAL_MAIN_WORKSPACE_ID;
    if (mapped && mapped !== cwdOrId && !mapped.startsWith("ext:"))
      return mapped;
    // A path within the primary checkout (the root OR any otherwise-unowned
    // subdir) belongs to the synthetic local-main workspace.
    if (f === root || f.startsWith(root + "/")) return LOCAL_MAIN_WORKSPACE_ID;
    return null;
  }

  /** A synthetic entry for the primary checkout so a remote client can browse
   *  the project root without a managed worktree. */
  private localMainEntry(): Workspace {
    return {
      id: LOCAL_MAIN_WORKSPACE_ID,
      repoSlug: "",
      repoRoot: this.root,
      branch: "",
      baseBranch: "",
      path: this.root,
      status: "in-progress",
      createdAt: 0,
      archivedAt: null,
      stashRef: null,
      prNumber: null,
      prState: null,
      prUrl: null,
      agentId: null,
      lastActiveAt: null,
      present: true,
    };
  }

  /** Strip absolute host paths from a workspace before it leaves for a RELAY
   *  client. The web UI is keyed by `id` (the engine resolves the cwd
   *  server-side from the id, never from a client-supplied path) and a chat
   *  binds to `path` only as an opaque join token — so we keep `path = id` (an
   *  opaque, non-host string that the web round-trips as `chat.folder` and that
   *  yields a non-blank display fallback) and BLANK the absolute `repoRoot`.
   *  Branch / repoSlug / status are kept for the picker's human label. Local
   *  clients never reach this — they get the full unredacted shape. */
  private redactWorkspaceForRemote(w: Workspace): Workspace {
    return {
      ...w,
      repoRoot: "",
      path: w.id,
    };
  }

  /** macOS symlinks /tmp, /var, /etc under /private — normalize so a folder
   *  captured as `/private/var/…` matches a workspace stored as `/var/…`. Mirrors
   *  the renderer's normalizePath (apps/desktop/src/renderer/state/workspace-resolution.ts) so
   *  both sides resolve a folder to the SAME workspace. */
  private static normalizeFolder(p: string): string {
    return p.replace(/^\/private(\/(?:var|tmp|etc)\/)/, "$1");
  }

  /** Resolve the workspace token for ownership and remote restrictions.
   * Unmanaged paths return null; opaque IDs and empty folders pass through. */
  private managedWorkspaceTokenForFolder(
    folder: string,
    workspaces: Workspace[],
  ): string | null {
    if (!folder) return folder;
    // Already an opaque id (no path separator) — a web-created chat's folder, or
    // the local-main sentinel. Leave it (it's not a host path).
    if (!folder.includes("/")) return folder;
    const f = WorkspaceService.normalizeFolder(folder);
    if (f === WorkspaceService.normalizeFolder(this.root)) {
      return LOCAL_MAIN_WORKSPACE_ID;
    }
    let owner: Workspace | null = null;
    let ownerPathLength = -1;
    for (const w of workspaces) {
      const wp = WorkspaceService.normalizeFolder(w.path);
      if ((f === wp || f.startsWith(wp + "/")) && wp.length > ownerPathLength) {
        owner = w;
        ownerPathLength = wp.length;
      }
    }
    return owner?.id ?? null;
  }

  /** Keep stored folders unchanged for trusted remote devices and hide chats
   * whose managed workspace is restricted. Resolve workspaces once per batch. */
  private redactChatsForRemote<T extends { folder: string }>(rows: T[]): T[] {
    if (rows.length === 0) return rows;
    // Trusted-device model: keep the REAL chat folders (remote == local). Only
    // drop chats whose workspace the owner restricted from remote — its
    // workspace is hidden, so its transcript must be too. No restrictions →
    // pass the rows through untouched.
    const restricted = listRemoteRestrictedWorkspaceIds();
    if (restricted.size === 0) return rows;
    const workspaces = listWorkspaces({});
    return rows.filter((row) => {
      const workspaceId = this.managedWorkspaceTokenForFolder(row.folder, workspaces);
      return workspaceId === null || !restricted.has(workspaceId);
    });
  }

  /** Whether the chat `chatId` lives in a workspace the owner restricted from
   *  remote — so a remote client must NOT be able to delete it or clear/truncate/
   *  overwrite its transcript. Resolves the chat's folder → workspace with the
   *  SAME managed-folder mapping as the list restriction filter. Unknown chat / no
   *  restrictions → false (allowed). Local clients never reach this. */
  private remoteChatRestricted(chatId: string): boolean {
    const chat = listChats().find((c) => c.id === chatId);
    if (!chat) return false;
    return this.remoteFolderRestricted(chat.folder);
  }

  private remoteFolderRestricted(folder: string): boolean {
    const restricted = listRemoteRestrictedWorkspaceIds();
    if (restricted.size === 0) return false;
    const workspaceId = this.managedWorkspaceTokenForFolder(folder, listWorkspaces({}));
    return workspaceId !== null && restricted.has(workspaceId);
  }

  /** Resolve a writable, currently-live cwd for the one-time legacy image
   * migration. A transcript read itself remains valid for an archived/missing
   * workspace; in that case we simply return the legacy payload unchanged.
   * Production also registers the window promise with the workspace lifecycle
   * barrier (lifecycleMutationWorkspaceId), closing the check-to-write race. */
  private legacyImageMigrationCwd(chatId: string): string | null {
    const location = getChatLocation(chatId);
    if (!location) return null;
    const workspaceId = this.workspaceIdForCwd(
      location.workspaceId ?? location.folder ?? undefined,
    );
    let cwd = location.folder ?? "";
    if (workspaceId === LOCAL_MAIN_WORKSPACE_ID) {
      if (!nodePath.isAbsolute(cwd)) cwd = this.root;
    } else if (workspaceId) {
      const workspace = getWorkspaceById(workspaceId);
      if (!workspace) return null;
      try {
        this.assertWorkspaceProcessStartAllowed(workspace);
      } catch {
        return null;
      }
      cwd = workspace.path;
    }
    if (!nodePath.isAbsolute(cwd)) return null;
    try {
      if (!fs.statSync(cwd).isDirectory()) return null;
    } catch {
      return null;
    }
    return cwd;
  }

  async handle(
    op: string,
    params: Params = {},
    opts: {
      remote?: boolean;
      transcriptWriter?: () => LocalTranscriptWriter | null;
      /** Verified transport account, never an operation parameter. */
      reviewUserId?: string;
      reviewUserName?: string;
      hostLocalResources?: boolean;
      gitMutationAdmitted?: boolean;
      designDirectoryResolved?: boolean;
      /** The Design reply shape is settled by an outer call. */
      designReplyShaped?: boolean;
      catalogAdmission?: DesignCatalogAdmission;
      /** Serialize transcript resets with provider admission/close. The service
       * decides whether history changes; the engine retires its live context. */
      withConversationMutation?: ConversationBarrier;
      previewAdmission?: DesignCatalogAdmission;
      configureDrive?: (enabled: boolean) => Promise<unknown>;
      /** What the engine last read about each open pull request; this Mac's window only. */
      pullRequestReadings?: () => WorkspacePullRequest[];
      /** The Auto-fix switches; this Mac's window only. */
      autoFix?: Pick<AutoFix, "list" | "set" | "again">;
      setPullRequestOrganizations?: (organizationIds: readonly string[]) => void;
    } = {},
  ): Promise<unknown> {
    if (designReplyCarriesFrames(op) && !opts.designReplyShaped) {
      const request = takeDesignNegotiation(params);
      const result = await this.handle(op, request.params, { ...opts, designReplyShaped: true });
      return designRendererNegotiatedAll(request.negotiated) ? result : designReplyForOlderRenderer(result, request.negotiated);
    }
    const remote = opts.remote === true;
    const hostLocalResources = opts.hostLocalResources ?? !remote;
    if (op.startsWith("drive.")) {
      const local = !remote && hostLocalResources;
      if (local && op === "drive.configure" && typeof params.enabled === "boolean" && opts.configureDrive)
        return opts.configureDrive(params.enabled);
      return handleDrive(op, params, local);
    }
    const lifecycleMutationWorkspaceId = this.lifecycleMutationWorkspaceId(
      op,
      params,
    );
    if (lifecycleMutationWorkspaceId) {
      const workspace = getWorkspaceById(lifecycleMutationWorkspaceId);
      if (workspace) {
        // Transcript windows remain readable while archived. Only their
        // optional legacy-image rewrite needs a live checkout, and the handler
        // below skips that rewrite when legacyImageMigrationCwd returns null.
        const isTranscriptWindow =
          op === "messages.window" || op === "messages.windowOlder";
        if (!isTranscriptWindow) {
          this.assertWorkspaceProcessStartAllowed(workspace);
        }

      }
    }
    // A remote client may freely edit its own chat metadata, but it must not
    // DESTROY a chat/transcript that lives in a remote-restricted workspace (that
    // chat is hidden from its list, so its data must be non-destroyable too).
    // Gate the destructive metadata ops on the target chat's workspace before the
    // switch reaches them. (chats.upsert/bulkUpsert add/move the client's own
    // rows, so their requested destination folders are checked separately.)
    if (remote) {
      const restricted = listRemoteRestrictedWorkspaceIds();
      const targetWorkspaceId = optStr(params, "workspaceId");
      if (targetWorkspaceId && restricted.has(targetWorkspaceId)) {
        throw new GitError({
          code: "REMOTE_RESTRICTED",
          message: "This workspace is restricted from remote access.",
        });
      }
      const targetChatId =
        op === "chats.delete" ? optStr(params, "id") : optStr(params, "chatId");
      if (targetChatId && this.remoteChatRestricted(targetChatId)) {
        throw new GitError({
          code: "REMOTE_RESTRICTED",
          message: "This chat is in a workspace restricted from remote access.",
        });
      }
      const directFolder =
        op === "chats.summariesForFolder" || op === "messages.search" || op === "chats.setComposerMode"
          ? optStr(params, "folder")
          : undefined;
      const chatInputs =
        op === "chats.upsert"
          ? [params.chat]
          : op === "chats.bulkUpsert" && Array.isArray(params.chats)
            ? params.chats
            : [];
      const targetsRestrictedFolder = chatInputs.some((input) => {
        if (!input || typeof input !== "object") return false;
        const folder = (input as Record<string, unknown>).folder;
        return (
          typeof folder === "string" && this.remoteFolderRestricted(folder)
        );
      });
      const targetsRestrictedChat = chatInputs.some((input) => {
        if (!input || typeof input !== "object") return false;
        const id = (input as Record<string, unknown>).id;
        return typeof id === "string" && this.remoteChatRestricted(id);
      });
      if (
        (directFolder && this.remoteFolderRestricted(directFolder)) ||
        targetsRestrictedFolder ||
        targetsRestrictedChat
      ) {
        throw new GitError({
          code: "REMOTE_RESTRICTED",
          message: "This chat is in a workspace restricted from remote access.",
        });
      }
    }
    if (
      !opts.gitMutationAdmitted &&
      lifecycleMutationWorkspaceId &&
      SERIALIZED_GIT_MUTATION_OPS.has(op)
    ) {
      const workspacePath = this.resolveReadCwd(
        lifecycleMutationWorkspaceId,
        remote,
      );
      const since = Date.now();
      return withWorkspaceGitMutation(
        workspacePath,
        () => this.handle(op, params, { ...opts, gitMutationAdmitted: true }),
        {
          scope: WORKTREE_ONLY_GIT_MUTATION_OPS.has(op)
            ? "worktree"
            : "repository",
        },
      ).finally(() => {
        if (!remote && FILE_WRITING_GIT_OPS.has(op)) fetchLfsFiles(workspacePath, { since, left: op === "git.pull" });
      });
    }
    if (!opts.designDirectoryResolved && DESIGN_DOCUMENT_MUTATIONS.has(op)) {
      return this.withDesignReadWorkspace(
        reqStr(params, "workspaceId"),
        remote,
        () =>
          this.handle(op, params, { ...opts, designDirectoryResolved: true }),
      );
    }
    if (opts.designDirectoryResolved && DESIGN_DOCUMENT_MUTATIONS.has(op) && typeof params.directoryId === "string") {
      const workspace = this.resolveDesignWorkspaceRecord(reqStr(params, "workspaceId"), remote);
      if (designDirectoryEntry(workspace.path, designDirectoryNameFor(workspace.path))?.id !== params.directoryId) {
        throw new GitError({ code: "VALIDATION_FAILED", message: "The active Design directory changed. Refresh before editing." });
      }
    }
    if (isDesignWorkspaceRoute(op)) {
      return handleDesignWorkspaceRoute(this.designRouteHost, op, params, {
        remote,
        hostLocalResources,
        ...(opts.catalogAdmission ? { catalogAdmission: opts.catalogAdmission } : {}),
        ...(opts.previewAdmission ? { previewAdmission: opts.previewAdmission } : {}),
      });
    }
    if (isCodeReviewOperation(op)) {
      return handleCodeReviewRoute({
        resolveReadCwd: (workspaceId, remoteRequest) => this.resolveReadCwd(workspaceId, remoteRequest),
        ownerRoots: () => this.codeReviewOwnerRoots(),
      }, op, params, {
        remote,
        userId: opts.reviewUserId,
        userName: opts.reviewUserName,
      });
    }
    switch (op) {
      case "design.status": {
        const workspace = this.resolveDesignWorkspaceRecord(reqStr(params, "workspaceId"), remote);
        return readDesignCheckoutStatus(workspace.path);
      }
      case "design.initialize": {
        const workspace = this.resolveDesignWorkspaceRecord(
          reqStr(params, "workspaceId"), remote,
        );
        await assertDesignCheckoutReadable(workspace.path);
        return withDesignWorkspaceMutation(workspace.path, () =>
          initializeWorkspaceDesign(workspace, async () => ({
            snapshot: await this.readDesignSnapshot(workspace, remote, {
              hostLocalResources,
            }),
          })),
        );
      }
      // ── Read: workspaces + files ──────────────────────────
      case "workspace.list": {
        const archived = optBool(params, "archived");
        const list = listWorkspaces({
          status: optStr(params, "status") as WorkspaceStatus | undefined,
          repoSlug: optStr(params, "repoSlug"),
          archived,
        });
        // The synthetic local-main trunk is a LIVE entry — never part of an
        // archived-only list (History).
        const base =
          archived === true ? list : [this.localMainEntry(), ...list.filter(row => row.id !== LOCAL_MAIN_WORKSPACE_ID)];
        // Enrich with per-row `hasChanges` ONLY when asked (the Dashboard) — this
        // fires git probes per live row, so the sidebar's frequent refetches
        // (which don't pass withChanges) stay git-free.
        const workspaces =
          optBool(params, "withChanges") === true
            ? await stampChangeState(base)
            : base;
        if (!remote) return { workspaces };
        // Relay client: drop workspaces the owner restricted from remote
        // (opt-out; default share-all). Real paths are kept — under the
        // trusted-device model (remote == local) a paired device is an operator
        // and needs real paths to open/spawn/create like local; the restriction
        // list, NOT path-hiding, is the boundary (a restricted workspace is gone
        // from this list entirely).
        const restricted = listRemoteRestrictedWorkspaceIds();
        return {
          workspaces: workspaces.filter((w) => !restricted.has(w.id)),
        };
      }
      // ── Remote-access restriction (per-workspace opt-out) ──
      // NOT on the remote allowlist (isRemoteAllowed) → these are LOCAL-ONLY:
      // the deny-by-default gate rejects them for a remote client, so a remote
      // device can neither read nor change what's hidden from it. The desktop
      // owner manages the list from repo settings.
      case "workspace.listRemoteRestricted": {
        return { ids: Array.from(listRemoteRestrictedWorkspaceIds()) };
      }
      case "workspace.setRemoteRestricted": {
        setWorkspaceRemoteRestricted(
          reqStr(params, "workspaceId"),
          params.restricted === true || params.restricted === "true",
        );
        return { ok: true };
      }
      // ── Working directories (per-worktree sparse-checkout) ──
      // Paired-host relays cannot use this picker: a selection removes folders
      // from the checkout. Both operations remain off the relay allowlist.
      //
      // No Zeros-side persistence on purpose: git already stores the cone in
      // the worktree's own `.git` config and it survives restarts. A second
      // copy in settings could only drift from the real thing.
      case "workspace.listWorkingDirectories": {
        const cwd = this.resolveReadCwd(reqStr(params, "workspaceId"), remote);
        return getWorkingDirectories(cwd, {
          designRoots: await designRootsForWorkingDirectories(cwd),
        });
      }
      case "workspace.setWorkingDirectories": {
        const raw = params.directories;
        if (!Array.isArray(raw)) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: "directories must be an array of directory names.",
          });
        }
        const workspaceId = reqStr(params, "workspaceId");
        const cwd = this.resolveReadCwd(workspaceId, remote);
        const directories = raw.filter(
          (d): d is string => typeof d === "string",
        );
        // Deafen the worktree watcher for the duration — the single most
        // expensive part of this operation, and the reason a save on a real
        // monorepo timed out.
        //
        // Chokidar subscribes PER DIRECTORY (v4 has no recursive mode), so
        // unlinking a folder makes it re-read every surviving parent directory
        // once per batch of events while tearing down one subscription per
        // removed subdirectory — all on the engine's single Bun thread. Measured
        // on Linux against a synthetic repo, watcher attached vs. not:
        //
        //     8k files   149ms → 630ms    (263ms of event-loop lag)
        //    30k files   387ms → 1766ms   (563ms)
        //    60k files   795ms → 3403ms   (1075ms)
        //
        // macOS is worse: each subscription is its own FSEvents stream and every
        // ancestor stream sees the same subtree events. Past ~15s of blocked
        // loop the host watchdog stops getting /health back, SIGKILLs the engine
        // MID-`git sparse-checkout` (the child shares the engine's process
        // group), and the renderer's in-flight request rejects with "Request
        // timeout: engine disconnected" — a scary error for work that was
        // succeeding. The same hazard is already handled this way for
        // archive/delete; this is the same rewrite with the same cure.
        //
        // Nothing is lost by going deaf: the op broadcasts its own DB_CHANGED,
        // which is the invalidation the watcher would have produced anyway.
        const suspension = await this.workspaceCheckoutWatchSuspender?.(
          workspaceId,
          cwd,
        );
        try {
          return await setWorkingDirectories(cwd, directories, {
            designRoots: await designRootsForWorkingDirectories(cwd),
          });
        } finally {
          // Always resume, including after a throw: the checkout is still live
          // (unlike archive/delete, nothing moved it), so leaving it unwatched
          // would silently stop reporting terminal/agent edits until restart.
          suspension?.resume();
        }
      }
      // ── Write: create a workspace (worktree) ──
      // A WRITE op, so remotely it runs through the same trust gate as other
      // writes (allowed for a trusted device; the repo isn't a restricted
      // workspace). Lets an authorized relay create a workspace — remote == local.
      case "workspace.create": {
        const repoRoot = reqStr(params, "repoRoot");
        if (remote) {
          // Security: a cloud client may only create a worktree
          // in a repo the owner already opened — never an arbitrary host path —
          // and caller-supplied copy/symlink paths remain dropped. Repository
          // lifecycle bytes are safe to honor now: setup/run-on-create execute
          // under the repo-code-task boundary, never with engine authority.
          // Drop basePullRequest here so a relay client cannot trigger a PR fetch.
          if (!isKnownRepoRoot(repoRoot)) {
            throw new GitError({
              code: "WORKSPACE_NOT_FOUND",
              message:
                "That repository isn't open in Zeros — open the folder first, then create a workspace.",
            });
          }
          if (params.fork !== undefined) {
            throw new GitError({ code: "REMOTE_RESTRICTED", message: "Workspaces can only be forked on their own computer." });
          }
          const created = await createWorkspace({
            repoRoot,
            repoSlug: optStr(params, "repoSlug"),
            baseBranch: optStr(params, "baseBranch"),
            prompt: optStr(params, "prompt"),
            agentId: optStr(params, "agentId"),
            runRepoScripts: true,
            allowAutoSetup: true,
          });
          const reply = { ...created };
          delete reply.baseRefresh;
          return reply;
        }
        const fork = localCreateFork(params);
        const input: CreateWorkspaceInput = {
          repoRoot,
          kind: workspaceKind(params),
          organizationId: optStr(params, "organizationId"),
          placement: workspacePlacement(params),
          repoSlug: optStr(params, "repoSlug"),
          baseBranch: optStr(params, "baseBranch"),
          basePullRequest: localCreatePullRequest(params.basePullRequest),
          continueSource: params.continueSource === true,
          targetBranch: optStr(params, "targetBranch"),
          prompt: optStr(params, "prompt"),
          setupScript: optStr(params, "setupScript"),
          copyPaths: optStrArr(params, "copyPaths"),
          symlinkPaths: optStrArr(params, "symlinkPaths"),
          agentId: optStr(params, "agentId"),
          // Optimistic-navigation handshake: the id + branch previously
          // reserved by workspace.prepareCreate. LOCAL-ONLY (the remote branch
          // above never forwards them) — a relay client gets a plain create.
          preparedId: optStr(params, "preparedId"),
          preparedBranch: optStr(params, "preparedBranch"),
          optimisticChatId: optStr(params, "optimisticChatId"),
          // Only the local desktop path may auto-pick up `.zeros/setup.sh`
          // (and even then only with the ZEROS_AUTORUN_SETUP_SH opt-in). The
          // remote branch above never sets this, so a remote client can't make a
          // repo-resident script run.
          allowAutoSetup: true,
        };
        return fork ? forkWorkspace(input, fork) : createWorkspace(input);
      }

      // LOCAL-ONLY, like the fork it precedes: what the person should know first.
      case "workspace.forkCheck": {
        if (remote) {
          throw new GitError({ code: "REMOTE_RESTRICTED", message: "Workspaces can only be forked on their own computer." });
        }
        const workspaceId = reqStr(params, "workspaceId");
        const { repositories } = params.agentsOnly === true ? { repositories: [] } : await checkWorkspaceFork(workspaceId);
        return { repositories, agentsWorking: this.agentsAtWork?.(workspaceId) ?? false };
      }

      // LOCAL-ONLY ownership repair after a confirmed organization leave or
      // deletion, or detaching a legacy Personal account ID. Local worktrees
      // remain the user's files and move to device Personal (null owner);
      // cloud rows stay attached to their server tenant.
      case "workspace.reassignLocalOrganization": {
        if (remote) {
          throw new GitError({
            code: "REMOTE_RESTRICTED",
            message: "Workspace ownership repair is desktop-only.",
          });
        }
        return reassignLocalWorkspaceOrganization(
          reqStr(params, "fromOrganizationId"),
          params.toOrganizationId === null
            ? null
            : reqStr(params, "toOrganizationId"),
        );
      }

      // ── Write: prepare a workspace identity for instant navigation. ──
      // LOCAL-ONLY: it is on no remote allowlist (deny-by-default refuses a
      // relay client before this guard), so keep the defence-in-depth check
      // anyway. Cheap and metadata-only by contract — validation + naming, no
      // mkdir/git mutation — so a disconnected caller leaks no directory.
      case "workspace.prepareCreate": {
        if (remote) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: "workspace.prepareCreate is local-only.",
          });
        }
        return prepareWorkspaceCreate({
          repoRoot: reqStr(params, "repoRoot"),
          kind: workspaceKind(params),
          repoSlug: optStr(params, "repoSlug"),
          prompt: optStr(params, "prompt"),
        });
      }

      // App-wide activity includes rowless trunk setup and run actions. This op
      // is local-only; `running` stays setup-only for older renderers.
      case "workspace.localSetupActivity":
        return {
          running: this.setupActivityGetter?.() ?? null,
          runActions: this.runActivityGetter?.() ?? null,
        };

      // ── Setup tab: live setup output + state. LOCAL-ONLY (absent from every
      // remote allowlist) so a remote client can't read host setup output. The
      // buffer/command come from the engine's SetupManager (injected getter);
      // a real workspace's `state` is also persisted on the row. The trunk /
      // "main" (synthetic `local:` id, no row) passes `repoRoot` instead and
      // reads the in-memory entry only. ──
      case "workspace.setupInfo": {
        const workspaceId = reqStr(params, "workspaceId");
        const ws = getWorkspaceById(workspaceId);
        const repoRoot = ws?.repoRoot ?? optStr(params, "repoRoot");
        if (!repoRoot) {
          throw new GitError({
            code: "WORKSPACE_NOT_FOUND",
            message: "Workspace not found.",
          });
        }
        // The active Local workspace asks for its setup summary on open,
        // including rowless main checkouts and plain project folders.
        if (!remote && !optBool(params, "statusOnly")) void driveFolders()?.open(workspaceId, repoRoot);
        const live: SetupInfo | null =
          this.setupInfoGetter?.(workspaceId) ?? null;
        const state = live?.state ?? ws?.setupState ?? null;
        // statusOnly: the Setup tab-dot poller refires on every workspaces
        // broadcast and needs just `state` — skip the command resolution
        // (disk stat + login-shell PATH) and the log payload (up to 512 KB).
        // The other fields are placeholders in this mode.
        if (optBool(params, "statusOnly")) {
          return {
            hasCommand: false,
            command: null,
            state,
            log: "",
            truncated: false,
          };
        }
        const options = {
          repoRoot,
          inlineCommand: resolveRepoScript(ws?.path ?? repoRoot, "setup") || undefined,
          allowAutoSetup: true,
        };
        const command = await resolveSetupCommand(options);
        const pending = ws && state == null && getWorkspaceMeta(workspaceId, SETUP_RESTORE_KEY);
        const setupRestoreId = pending && await resolveRepositorySetupCommand(options) ? pending : undefined;
        // omitLog: the chat's provenance row needs `hasCommand` (to tell
        // "Configure setup script" from "Completed setup script") but never
        // renders the output — and it re-pulls on every workspaces broadcast
        // like the tab dot does. Shipping the log to it would push up to
        // 512 KB over the bridge per broadcast for bytes nothing reads.
        // statusOnly can't serve this: it reports hasCommand:false as a
        // placeholder, which would read as "no setup script configured".
        if (optBool(params, "omitLog")) {
          return {
            hasCommand: !!command,
            ...(setupRestoreId && { setupRestoreId }),
            command: live?.command ?? command,
            state,
            log: "",
            truncated: false,
          };
        }
        return {
          hasCommand: !!command,
          ...(setupRestoreId && { setupRestoreId }),
          command: live?.command ?? command,
          state,
          log: live?.log ?? "",
          truncated: live?.truncated ?? false,
        };
      }
      // ── Setup tab: (re)run setup in the background. Repository-controlled
      // bytes run through the selected repo-code-task boundary, so a cloud client may
      // trigger the same action for a managed workspace. A raw-path rowless
      // trunk remains desktop-only. A real
      // workspace runs in its worktree; the trunk (`local:` id + `repoRoot`)
      // runs in the repo root itself. ──
      case "workspace.rerunSetup": {
        const workspaceId = reqStr(params, "workspaceId");
        const ws = getWorkspaceById(workspaceId);
        const localRepoRoot = optStr(params, "repoRoot");
        const id = params.setupRestoreId === undefined ? undefined : reqStr(params, "setupRestoreId");
        if (id !== undefined && (!ws || ws.archivedAt != null || ws.setupState != null || this.restoreSetupStarts.has(workspaceId) ||
            getWorkspaceMeta(workspaceId, SETUP_RESTORE_KEY) !== id)) return { ok: false, hasCommand: false };
        if (remote && !ws) {
          throw new GitError({
            code: "REMOTE_RESTRICTED",
            message:
              "Cloud setup requires a managed workspace id; raw repository paths are refused.",
          });
        }
        if (!ws && !localRepoRoot) {
          throw new GitError({
            code: "WORKSPACE_NOT_FOUND",
            message: "Workspace not found.",
          });
        }
        const settled = this.holdSetup(workspaceId, { cwd: ws?.path ?? localRepoRoot! });
        if (id !== undefined) this.restoreSetupStarts.add(workspaceId);
        try {
          const started = ws
            ? await this.triggerWorkspaceSetup(ws, { setupRestoreId: id })
            : await this.triggerLocalMainSetup(workspaceId, localRepoRoot!);
          return { ok: started, hasCommand: started };
        } finally {
          if (id !== undefined) this.restoreSetupStarts.delete(workspaceId);
          settled();
        }
      }
      // ── Setup tab: stop a live setup run (records "stopped", not "failed").
      // Cloud control is allowed only for a managed workspace id. ──
      case "workspace.stopSetup": {
        const workspaceId = reqStr(params, "workspaceId");
        if (remote && !getWorkspaceById(workspaceId)) {
          throw new GitError({
            code: "REMOTE_RESTRICTED",
            message:
              "Cloud setup control requires a managed workspace id; raw repository paths are refused.",
          });
        }
        if (!getWorkspaceById(workspaceId) && !optStr(params, "repoRoot")) {
          throw new GitError({
            code: "WORKSPACE_NOT_FOUND",
            message: "Workspace not found.",
          });
        }
        this.setupStopper?.(workspaceId);
        return { ok: true };
      }
      // ── Run tab: per-action run statuses (live + durable last-run). LOCAL-
      // ONLY (absent from every remote allowlist), mirroring workspace.setupInfo.
      // The renderer supplies the deterministic per-action session ids it
      // computed (runSessionId); durable rows come from the workspace row when
      // one exists — the trunk (`local:` id, no row) reads in-memory only. ──
      case "workspace.runInfo": {
        const workspaceId = reqStr(params, "workspaceId");
        const ws = getWorkspaceById(workspaceId);
        const repoRoot = ws?.repoRoot ?? optStr(params, "repoRoot");
        if (!repoRoot) {
          throw new GitError({
            code: "WORKSPACE_NOT_FOUND",
            message: "Workspace not found.",
          });
        }
        const raw = (params as { sessionIds?: unknown }).sessionIds;
        const sessionIds = Array.isArray(raw)
          ? raw.filter(
              (s): s is string => typeof s === "string" && isRunSessionId(s),
            )
          : [];
        return {
          actions: this.runInfoGetter?.(sessionIds, ws ? ws.id : null) ?? {},
        };
      }
      // ── Run tab: start (or focus) a run action in the background. The command
      // is a repo-code-task boundary process, so cloud has the same managed-workspace
      // control while raw-path rowless trunks remain desktop-only.
      // The COMMAND is resolved engine-side from the repo's settings by
      // actionId; the client never supplies it. A real workspace runs in its
      // worktree; the trunk (`local:` id + `repoRoot`) in the repo root. ──
      case "workspace.startRun": {
        const workspaceId = reqStr(params, "workspaceId");
        const ws = getWorkspaceById(workspaceId);
        if (remote && !ws) {
          throw new GitError({
            code: "REMOTE_RESTRICTED",
            message:
              "Cloud run actions require a managed workspace id; raw repository paths are refused.",
          });
        }
        const localRepoRoot = optStr(params, "repoRoot");
        const repoRoot = ws?.repoRoot ?? localRepoRoot;
        if (!repoRoot) {
          throw new GitError({
            code: "WORKSPACE_NOT_FOUND",
            message: "Workspace not found.",
          });
        }
        const actionId = reqStr(params, "actionId");
        const sessionId = reqStr(params, "sessionId");
        if (!isRunSessionId(sessionId)) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: "Not a run session id.",
          });
        }
        const action = resolveRunActions(ws?.path ?? repoRoot).find(
          (a) => a.id === actionId,
        );
        if (!action || !this.runStarter) {
          return { ok: false, hasCommand: false, alreadyRunning: false };
        }
        if (ws) this.assertWorkspaceProcessStartAllowed(ws);
        const res = await this.runStarter({
          sessionId,
          workspaceId: ws ? ws.id : null,
          actionId,
          command: action.command,
          exclusive: !remote && exclusiveWorkspaceRuns(ws?.path ?? repoRoot),
          confirmation: optStr(params, "confirmation"),
          oneShot: runActionOneShot(action),
          cwd: ws?.path ?? repoRoot,
          repoRoot,
        });
        return {
          ok: true,
          hasCommand: true,
          alreadyRunning: res.alreadyRunning,
          ...(res.confirmation ? { confirmation: res.confirmation } : {}),
          // A Stop (or the archive reaper) landed while the env was still
          // resolving, so nothing spawned. Passed through so the renderer does
          // not open a run tab that would attach to nothing — see RunStartResult.
          cancelled: res.cancelled === true,
        };
      }
      // ── Run tab: stop a live run (records "stopped", not "failed").
      // Cloud callers must identify the managed owner as well as the session. ──
      case "workspace.stopRun": {
        const workspaceId = optStr(params, "workspaceId");
        if (remote && (!workspaceId || !getWorkspaceById(workspaceId))) {
          throw new GitError({
            code: "REMOTE_RESTRICTED",
            message:
              "Cloud run control requires a managed workspace id; raw session ids are refused.",
          });
        }
        const sessionId = reqStr(params, "sessionId");
        if (!isRunSessionId(sessionId)) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: "Not a run session id.",
          });
        }
        this.runStopper?.(
          sessionId,
          remote ? (workspaceId as string) : undefined,
        );
        return { ok: true };
      }
      // ── Run tab: one run's buffered output. The terminal replays this when it
      // mounts too late to attach to a fast-exiting run PTY (an instant build/
      // lint failure, a dev server that died on boot) — the live PTY mirror is
      // disposed on exit, so this engine buffer is the only copy. LOCAL-ONLY
      // (absent from every remote allowlist, like workspace.runInfo) — run
      // output is host data. Unknown / non-run ids read back empty. ──
      case "workspace.runLog": {
        const sessionId = reqStr(params, "sessionId");
        if (!isRunSessionId(sessionId)) {
          return { log: "", truncated: false };
        }
        const expectedWorkspaceId = remote
          ? reqStr(params, "workspaceId")
          : undefined;
        if (expectedWorkspaceId && !getWorkspaceById(expectedWorkspaceId)) {
          throw new GitError({
            code: "WORKSPACE_NOT_FOUND",
            message: "Workspace not found.",
          });
        }
        return (
          this.runLogGetter?.(sessionId, expectedWorkspaceId) ?? {
            log: "",
            truncated: false,
          }
        );
      }
      // ── Read: projects — unified Zeros DB, seeded from workspaces ──
      // ── Read: browse host directories (folder picker) ──
      // Lets an authorized relay pick a folder on the host to open as a project.
      // Remote-readable (trusted-device model); read-only.
      case "fs.listDir": {
        return listHostDirectories(optStr(params, "path"), remote);
      }

      case "project.removalWorkspaces": {
        const repoRoot = reqStr(params, "repoRoot");
        const workspaces = await repositoryRemovalWorkspaces(repoRoot, optStr(params, "registeredRoot"));
        if (!workspaces) return { workspaces: [], entryOnly: true };
        const aliases = [...new Set(workspaces.map(row => row.repoRoot))].filter(root => root !== repoRoot);
        // The live sidebar index omits archived rows. Protect their saved
        // folders too, even when they are descendants of a removed checkout.
        const ids = new Set(workspaces.map(ws => ws.id));
        const retainedRoots = new Set<string>(), retainedChatIds: string[] = [];
        const roots = new Set([repoRoot, ...workspaces.map(ws => ws.path)].map(WorkspaceService.normalizeFolder));
        const overlaps = (folder: string) => {
          for (let path = WorkspaceService.normalizeFolder(folder); path.startsWith("/"); path = path.slice(0, path.lastIndexOf("/")))
            if (roots.has(path)) return true;
          return false;
        };
        const owners = openZerosDb().prepare<[], { id: string; path: string; chat: string | null; folder: string | null }>(
          "SELECT w.id, w.path, c.id AS chat, c.folder FROM workspaces w LEFT JOIN chats c ON c.workspace_id = w.id",
        );
        for (const row of owners.iterate()) {
          if (ids.has(row.id)) continue;
          if (overlaps(row.path)) retainedRoots.add(row.path);
          if (row.chat && row.folder && overlaps(row.folder)) retainedChatIds.push(row.chat);
        }
        return { workspaces, aliases, retainedRoots: [...retainedRoots], retainedChatIds };
      }
      case "project.removalChanges": {
        const ws = await verifyRemovalOwner(reqStr(params, "workspaceId"), reqStr(params, "repoRoot"));
        return { uncommitted: await removalChangeCount(ws) };
      }
      case "project.list": {
        // Projects come from the repos table — populated ONLY by explicit user
        // actions (desktop "open folder" → project.upsert write-through). We do
        // NOT seed the engine's OWN root (the synthetic local-main entry) as a
        // project: auto-adding the daemon's cwd is the phantom-projects
        // anti-pattern (it surfaced the dev source tree + its parent repo). We
        // still pass the real managed worktrees so a worktree's parent repo —
        // which the user DID open to create it — has a row even if write-through
        // hasn't landed yet; the engine's own root is excluded.
        const all = listWorkspaces({});
        const projects = listProjects(all);
        // Trusted-device model (remote == local): send the REAL repoRoot +
        // origin so the web can open folders and create workspaces by path,
        // exactly like the desktop. (Path-hiding was superseded by the
        // per-workspace restriction list as the access boundary.)
        return { projects };
      }
      // ── Write: projects (desktop write-through; restriction-gated remote) ──
      case "project.reconcileGithubRemote": {
        const repoRoot = reqStr(params, "repoRoot");
        this.assertSettingsRepoRoot(repoRoot, remote);
        return reconcileGithubRepository(repoRoot);
      }
      case "project.upsert": {
        const repoRoot = reqStr(params, "repoRoot");
        assertRemoteRepoRootAllowed(repoRoot, remote);
        if (isRemovedRepoRoot(repoRoot)) await reconcileReaddedRepoWorkspaces(repoRoot);
        upsertRepoByRoot({
          repoRoot,
          repoSlug: optStr(params, "repoSlug"),
          name: optStr(params, "name"),
          originUrl: params.originUrl === null ? null : optStr(params, "originUrl"),
          originRevision: typeof params.originRevision === "number" && Number.isSafeInteger(params.originRevision) && params.originRevision >= 0
            ? params.originRevision : 0,
        });
        return { ok: true, project: projectForRoot(repoRoot) };
      }
      case "project.remove": {
        const repoRoot = reqStr(params, "repoRoot");
        // Without the wish only the entry leaves the list. A paired device cannot delete chats for good.
        if (remote || !optBool(params, "deleteChats")) {
          removeRepoByRoot(repoRoot);
          return { ok: true };
        }
        const chatFolder = optStr(params, "chatFolder"), keep = optStrArr(params, "keepChats");
        const folders = repositoryFolders(repoRoot, chatFolder);
        this.removedFolders.add(folders);
        let chats: number;
        try {
          chats = await this.withSelectedChatsStopped(() => repositoryChats(repoRoot, chatFolder, keep), opts.withConversationMutation, (current) =>
            openZerosDb().transaction(() => {
              deleteRepositoryReviewComments(repoRoot);
              hideChatsForErasure(current);
              removeRepoByRoot(repoRoot);
              return current.length;
            })());
        } finally {
          this.removedFolders.delete(folders);
        }
        void this.chatErasures.start();
        return { ok: true, chats };
      }
      case "project.rename": {
        renameRepoByRoot(reqStr(params, "repoRoot"), reqStr(params, "name"));
        return { ok: true };
      }
      case "project.bulkUpsert": {
        const raw = Array.isArray(params.projects) ? params.projects : [];
        const rows = raw
          .map((p) => {
            const o = (p ?? {}) as Record<string, unknown>;
            return {
              canonicalId: typeof o.canonicalId === "string" ? o.canonicalId : undefined,
              repoRoot: typeof o.repoRoot === "string" ? o.repoRoot : "",
              repoSlug: typeof o.repoSlug === "string" ? o.repoSlug : undefined,
              name: typeof o.name === "string" ? o.name : undefined,
              originUrl: typeof o.originUrl === "string" || o.originUrl === null ? o.originUrl : undefined,
              originRevision: typeof o.originRevision === "number" && Number.isSafeInteger(o.originRevision) && o.originRevision >= 0
                ? o.originRevision : 0,
            };
          })
          .filter((p) => p.repoRoot);
        // Fail-closed: a remote batch with ANY path outside ~ is rejected whole.
        for (const r of rows) assertRemoteRepoRootAllowed(r.repoRoot, remote);
        // A stale renderer may reconnect after Git and SQLite committed a move.
        const skippedRoots: string[] = [];
        const current = [];
        for (const row of rows) {
          // A missing folder alone can just be an unplugged disk. Only skip
          // a retired entry or one whose native identity now lives elsewhere.
          if (!remote && !isKnownRepoRoot(row.repoRoot) && workspacePathIsAbsent(row.repoRoot) &&
              (isRemovedRepoRoot(row.repoRoot) || row.canonicalId && listProjects([]).some(p => p.canonicalId === row.canonicalId))) {
            skippedRoots.push(row.repoRoot);
            continue;
          }
          if (isRemovedRepoRoot(row.repoRoot)) await reconcileReaddedRepoWorkspaces(row.repoRoot);
          current.push(row);
        }
        bulkUpsertRepos(current);
        return { ok: true, skippedRoots };
      }

      // ── Team context — the team settings layer ──
      // The renderer (which owns the control-plane session) couriers the
      // active team's settings doc into the engine's in-memory slot.
      // LOCAL-ONLY via the deny-by-default remote allowlists AND an explicit
      // guard — a paired remote device must never plant settings that feed
      // agent spawns on this machine.
      case "team.setContext": {
        if (remote) {
          throw new GitError({
            code: "REMOTE_RESTRICTED",
            message: "team.setContext is local-only.",
          });
        }
        const doc =
          typeof params.doc === "object" &&
          params.doc !== null &&
          !Array.isArray(params.doc)
            ? (params.doc as Record<string, unknown>)
            : null;
        setTeamContext({ teamId: optStr(params, "teamId") ?? null, doc, mcpOrganizationId: optStr(params, "mcpOrganizationId") ?? null });
        return { ok: true, ...getTeamContextMeta() };
      }

      // ── Settings (TOML layers — engine-owned) ──
      // Layered settings.toml files: user (~/.zeros) + per-repo (.zeros/ in the
      // repo). The engine is the ONLY reader/writer; clients see resolved
      // values + per-leaf provenance over these ops. Repo layers are addressed
      // by repoRoot; a REMOTE client may only target a repo the owner opened
      // (same clamp as workspace.create — never an arbitrary host path).
      case "settings.resolve": {
        const repoRoot = optStr(params, "repoRoot");
        // mainRepoRoot (optional, per-workspace view): repo-local resolves from
        // the main checkout, workspace-local from the worktree `repoRoot`.
        const mainRepoRoot = optStr(params, "mainRepoRoot");
        if (repoRoot) this.assertSettingsRepoRoot(repoRoot, remote);
        if (mainRepoRoot) this.assertSettingsRepoRoot(mainRepoRoot, remote);
        // The Local renderer may name the organization a user-level view is
        // for; a paired remote device never selects the organization layer.
        const ownerOrganizationId = remote ? undefined : optStr(params, "ownerOrganizationId");
        const resolved = projectResolvedSettingsForClient(this.settingsOp(() =>
          opSettingsResolve(repoRoot, mainRepoRoot,
            ownerOrganizationId ? { organizationId: ownerOrganizationId } : undefined),
        ));
        return remote ? redactResolvedForRemote(resolved) : resolved;
      }
      // Files to copy — everything the settings pane renders in one read:
      // which source won (.worktreeinclude / file_include_globs / the default),
      // what those patterns resolve to ON DISK right now, per-pattern match
      // counts, and which rows need a warning. `patterns` previews an UNSAVED
      // draft from the textarea.
      //
      // LOCAL-ONLY (absent from every remote allowlist). It expands patterns
      // into the actual on-disk set of GITIGNORED paths — exactly what
      // `file.tree` filters out for remote clients and `file.read` refuses to
      // open — plus their sizes and the verbatim text of `.worktreeinclude`.
      // A caller-supplied `patterns: ["*"]` turns it into a directory listing
      // of every ignored file in any repo the owner has opened, and an
      // attacker-chosen list also drives up to MAX_ATTRIBUTED_PATTERNS extra
      // tree walks per request. The settings pane is a desktop surface; when a
      // remote one needs this, it needs its own filtered shape, not this one.
      case "filesToCopy.preview": {
        if (remote) {
          throw new GitError({
            code: "REMOTE_PATH_DENIED",
            message: "Files-to-copy preview is only available on the desktop.",
          });
        }
        const repoRoot = reqStr(params, "repoRoot");
        const mainRepoRoot = optStr(params, "mainRepoRoot");
        return await previewFilesToCopy(repoRoot, {
          ...(mainRepoRoot ? { mainRepoRoot } : {}),
          // Not optStrArr: an EMPTY draft array is meaningful ("I cleared the
          // box"), and optStrArr collapses it to undefined ("use the saved
          // patterns") — the preview would then contradict the box.
          ...(Array.isArray(params.patterns)
            ? { patterns: strArr(params, "patterns") }
            : {}),
        });
      }
      case "settings.syncPreferences": {
        if (remote)
          throw new Error("Personal preferences belong to this device.");
        const preferences = syncPersonalPreferences(
          params.legacy ?? {},
          params.changes ?? {},
        );
        // Read with the answer, before anything else can commit.
        return { preferences, revision: settingsStoreRevision() };
      }
      case "settings.syncAgentPreferences": {
        if (remote) throw new Error("Agent preferences belong to this device.");
        return syncAgentPreferences(params.legacy ?? {}, params.changes ?? []);
      }
      case "extensions.list":
      case "skills.listZeros":
      case "skills.saveZeros":
      case "skills.removeZeros":
      case "skills.setZerosEnabled":
      case "skills.renameZeros":
      case "skills.setZerosUsedIn": {
        if (remote)
          throw new Error(
            "Local customization is available only on this device.",
          );
        const requestedRoot = optStr(params, "repoRoot");
        if (requestedRoot) this.assertSettingsRepoRoot(requestedRoot, false);
        const repoRoot = requestedRoot
          ? personalRepoRoot(requestedRoot)
          : undefined;
        if (repoRoot) this.assertSettingsRepoRoot(repoRoot, false);
        if (op === "skills.listZeros") return effectiveZerosSkills(repoRoot);
        if (op === "skills.saveZeros") {
          const input = saveZerosSkillSchema.parse({ ...params, repoRoot });
          return saveZerosSkill(input, repoRoot, input.expectedRevision);
        }
        if (op === "skills.removeZeros") {
          const input = removeZerosSkillSchema.parse({ ...params, repoRoot });
          removeZerosSkill(input.name, repoRoot, input.expectedRevision);
          return { ok: true };
        }
        if (op === "skills.setZerosEnabled") {
          const input = setZerosSkillEnabledSchema.parse({ ...params, repoRoot });
          if (input.builtin) {
            if (repoRoot) throw new Error("Built-in skills are switched for this computer.");
            setBuiltinZerosSkillEnabled(input.name, input.enabled);
          } else setZerosSkillEnabled(input.name, repoRoot, input.enabled);
          return { ok: true };
        }
        if (op === "skills.setZerosUsedIn") {
          if (repoRoot) throw new Error("Used in belongs to your own skills.");
          const input = setZerosSkillUsedInSchema.parse(params);
          // Each repository is one of this computer's checkouts; it is kept as its main checkout.
          for (const folder of input.repoRoots ?? []) this.assertSettingsRepoRoot(folder, false);
          setZerosSkillUsedIn(input.name, input.repoRoots);
          return { ok: true };
        }
        if (op === "skills.renameZeros") {
          const input = renameZerosSkillSchema.parse({ ...params, repoRoot });
          return renameZerosSkill(input.name, input.newName, repoRoot, input.expectedRevision);
        }
        const query = extensionQuerySchema.parse({ ...params, repoRoot });
        return collectExtensionInventory(
          query,
          () => nativeExtensionInventory(query),
          this.nativeExtensionReader ?? undefined,
        );
      }
      case "settings.read": {
        const layer = reqStr(params, "layer");
        if (!(READABLE_LAYERS as readonly string[]).includes(layer)) {
          throw new GitError({
            code: "SETTINGS_BAD_LAYER",
            message: `Unknown settings layer '${layer}'.`,
          });
        }
        const requestedRoot = optStr(params, "repoRoot");
        if (requestedRoot) this.assertSettingsRepoRoot(requestedRoot, remote);
        const repoRoot = requestedRoot
          ? layer === "workspace-local"
            ? personalWorkspaceRoot(requestedRoot)
            : personalRepoRoot(requestedRoot)
          : undefined;
        if (repoRoot) this.assertSettingsRepoRoot(repoRoot, remote);
        // With the local MCP store active, This computer servers come from zeros.db.
        const result = withStoredMcpServers(
          this.settingsOp(() => opSettingsRead(layer as ReadableLayer, repoRoot)),
          repoRoot,
        );
        // Orders this answer against the personal preference sync's writes in other windows.
        if (layer === "user" && !remote)
          return { ...result, revision: settingsStoreRevision() };
        // Strip the raw `text` for remote — it's the unmasked file (secret-shaped
        // env VALUES would leak); the redacted `doc` is enough for the web form.
        return remote
          ? { ...result, doc: redactDocForRemote(result.doc), text: undefined }
          : result;
      }
      case "settings.write": {
        const layer = reqStr(params, "layer");
        if (!(WRITABLE_LAYERS as readonly string[]).includes(layer)) {
          throw new GitError({
            code: "SETTINGS_BAD_LAYER",
            message: `Settings layer '${layer}' is not writable.`,
          });
        }
        const requestedRoot = optStr(params, "repoRoot");
        if (requestedRoot) this.assertSettingsRepoRoot(requestedRoot, remote);
        const repoRoot = requestedRoot
          ? layer === "workspace-local"
            ? personalWorkspaceRoot(requestedRoot)
            : personalRepoRoot(requestedRoot)
          : undefined;
        if (repoRoot) this.assertSettingsRepoRoot(repoRoot, remote);
        const patch = params.patch;
        if (
          typeof patch !== "object" ||
          patch === null ||
          Array.isArray(patch)
        ) {
          throw new GitError({
            code: "SETTINGS_BAD_PATCH",
            message: "settings.write requires a `patch` object.",
          });
        }
        // With the local MCP store active, This computer servers are edited through mcp.saveServer only.
        assertPatchLeavesMcpServers(layer, repoRoot, patch);
        const hasDesignDirectoryPatch = (() => {
          const design = (patch as Record<string, unknown>).design;
          if (!design || typeof design !== "object" || Array.isArray(design)) {
            return false;
          }
          return (
            Object.prototype.hasOwnProperty.call(design, "directory") ||
            Object.prototype.hasOwnProperty.call(design, "directory_id")
          );
        })();
        const hasDesignIsolationPatch = (() => {
          const design = (patch as Record<string, unknown>).design;
          if (!design || typeof design !== "object" || Array.isArray(design)) {
            return false;
          }
          const isolation = (design as Record<string, unknown>).isolation;
          return Boolean(
            isolation &&
            typeof isolation === "object" &&
            !Array.isArray(isolation) &&
            Object.prototype.hasOwnProperty.call(isolation, "mode"),
          );
        })();
        // Reject remote Design writes before projecting privileged local
        // settings. This prevents malformed files and live territory identity
        // from becoming a remote settings oracle.
        if (
          remote &&
          [
            "design",
            "preferences",
            "preferences_version",
            "agent_preferences_version",
          ].some((key) => Object.prototype.hasOwnProperty.call(patch, key))
        ) {
          throw new GitError({
            code: "SETTINGS_REMOTE_KEY_DENIED",
            message:
              "Remote clients cannot write settings keys: design or personal preferences. Edit this on the desktop.",
          });
        }
        const designSettingsPreview =
          hasDesignDirectoryPatch || hasDesignIsolationPatch
            ? this.settingsOp(() =>
                opSettingsPreviewWrite(
                  layer as WritableLayer,
                  patch as Record<string, unknown>,
                  repoRoot,
                ),
              )
            : null;
        const affectedDesignWorkspaces = hasDesignDirectoryPatch
          ? listWorkspaces({ archived: false }).filter((candidate) => {
              if (!repoRoot) return layer === "user";
              if (layer === "workspace-local")
                return (
                  personalWorkspaceRoot(candidate.path) ===
                  personalWorkspaceRoot(repoRoot)
                );
              return (
                personalRepoRoot(candidate.repoRoot) ===
                  nodePath.resolve(repoRoot) ||
                nodePath.resolve(candidate.path) === nodePath.resolve(repoRoot)
              );
            })
          : [];
        const pointerTransitions = hasDesignDirectoryPatch
          ? (() => {
              const preview = designSettingsPreview!;
              return affectedDesignWorkspaces.map((candidate) => {
                const projected = opSettingsResolveWithOverride(
                  candidate.path,
                  candidate.repoRoot,
                  preview,
                );
                const next =
                  designDirectoryFromSettings(
                    candidate.path,
                    projected.effective,
                  ) ?? DEFAULT_DESIGN_DIRECTORY_NAME;
                return {
                  workspace: candidate,
                  before: designDirectoryNameFor(candidate.path),
                  next,
                };
              });
            })()
          : [];
        if (
          pointerTransitions.some(({ before, next }) => before !== next) &&
          params.confirmDesignDirectoryChange !== true
        ) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message:
              "Changing the active Design directory for a live workspace requires explicit confirmation.",
            remediation:
              "Confirm the Design folder change in the desktop settings UI.",
          });
        }
        for (const { workspace, before, next } of pointerTransitions) {
          if (before === next) continue;
          await validateDesignDirectoryPointerTarget(workspace.path, next);
        }
        // Cloud writes have the local settings surface for execution-bearing
        // keys because their consumers use the selected boundary. Authority-retargeting
        // keys remain on the denylist, and secret-shaped env names are refused
        // before the patch reaches disk.
        if (remote) {
          const denied = REMOTE_WRITE_DENYLIST.filter((k) =>
            Object.prototype.hasOwnProperty.call(patch, k),
          );
          if (denied.length > 0) {
            throw new GitError({
              code: "SETTINGS_REMOTE_KEY_DENIED",
              message: `Remote clients cannot write settings keys: ${denied.join(", ")}. Edit these on the desktop.`,
            });
          }
          // Symmetric with read masking: a paired device may not park a
          // secret-shaped NAME in the `env` table. (Reads already mask these and
          // the spawn path strips them, but refusing the write keeps the file
          // itself clean and tells the client why.)
          const secretEnvNames = secretEnvNamesInPatch(patch);
          if (secretEnvNames.length > 0) {
            throw new GitError({
              code: "SETTINGS_REMOTE_SECRET_ENV",
              message: `Remote clients cannot set secret-shaped env names: ${secretEnvNames.join(", ")}. Keep credentials in the Keychain; edit the env table on the desktop.`,
            });
          }
        }
        const changedPointers = pointerTransitions.filter(
          ({ before, next }) => before !== next,
        );
        // Retired `design.isolation` input is discarded by the settings
        // sanitizer. It cannot select a Code execution backend or rewrite the
        // checkout; execution routing is owned solely by the engine actor.
        if (changedPointers.length === 0) {
          return this.settingsOp(() =>
            opSettingsWrite(
              layer as WritableLayer,
              patch as Record<string, unknown>,
              repoRoot,
            ),
          );
        }

        // Hold every affected workspace's Design mutation lane in stable order
        // while one shared settings file is replaced. Scoped tool admission
        // stays paused until the new pointer is durable.
        const ordered = [...changedPointers].sort((left, right) =>
          nodePath
            .resolve(left.workspace.path)
            .localeCompare(nodePath.resolve(right.workspace.path)),
        );
        const lockedWorkspaces = [
          ...new Map(
            ordered.map(({ workspace }) => [workspace.id, workspace] as const),
          ).values(),
        ].sort((left, right) =>
          nodePath
            .resolve(left.path)
            .localeCompare(nodePath.resolve(right.path)),
        );
        const transitionAt = async (
          index: number,
        ): Promise<ReturnType<typeof opSettingsWrite>> => {
          if (index < lockedWorkspaces.length) {
            return withDesignWorkspaceMutation(
              lockedWorkspaces[index]!.path,
              () => transitionAt(index + 1),
            );
          }
          for (const transition of ordered) {
            await validateDesignDirectoryPointerTarget(
              transition.workspace.path,
              transition.next,
            );
          }
          const transitionTargets = ordered.map((transition) => ({
            workspaceId: transition.workspace.id,
            designDirectory: nodePath.join(
              transition.workspace.path,
              ...transition.next.split("/"),
            ),
          }));
          return this.withDesignTerritoryTransition(
            transitionTargets,
            async () => {
              // Remove any ACL left by an older build from the old territory
              // after affected Design tool grants are revoked. Do this before the
              // settings write so a cleanup failure leaves the pointer unchanged.
              for (const transition of ordered) {
                primeDesignDirectoryName(
                  transition.workspace.path,
                  transition.before,
                );
                await unfenceDesignDirectory(transition.workspace.path);
              }

              const written = this.settingsOp(() =>
                opSettingsWrite(
                  layer as WritableLayer,
                  patch as Record<string, unknown>,
                  repoRoot,
                ),
              );
              for (const transition of ordered) {
                // Prime only the validated effective pointer. Re-resolving
                // here would reintroduce a TOCTOU gap after validation.
                primeDesignDirectoryName(
                  transition.workspace.path,
                  transition.next,
                );
              }
              return written;
            },
          );
        };
        return transitionAt(0);
      }
      case "settings.writeRaw": {
        // LOCAL-ONLY: raw text bypasses the per-key denylist settings.write
        // enforces (a remote raw write could plant scripts/secrets), so it sits
        // on no remote allowlist. Defensive guard in case that ever changes.
        if (remote) {
          throw new GitError({
            code: "SETTINGS_REMOTE_KEY_DENIED",
            message: "Raw settings editing is desktop-only.",
          });
        }
        const layer = reqStr(params, "layer");
        if (!(WRITABLE_LAYERS as readonly string[]).includes(layer)) {
          throw new GitError({
            code: "SETTINGS_BAD_LAYER",
            message: `Settings layer '${layer}' is not writable.`,
          });
        }
        const requestedRoot = optStr(params, "repoRoot");
        if (requestedRoot) this.assertSettingsRepoRoot(requestedRoot, remote);
        const repoRoot = requestedRoot
          ? layer === "workspace-local"
            ? personalWorkspaceRoot(requestedRoot)
            : personalRepoRoot(requestedRoot)
          : undefined;
        if (repoRoot) this.assertSettingsRepoRoot(repoRoot, remote);
        const text = params.text;
        if (typeof text !== "string") {
          throw new GitError({
            code: "SETTINGS_BAD_PATCH",
            message: "settings.writeRaw requires a `text` string.",
          });
        }
        // Raw editing deliberately bypasses the structured patch path. Until a
        // raw-document preview can run the same multi-workspace scoped-tool
        // identity transition atomically, it may not change the pointer.
        let rawDocument: Record<string, unknown>;
        try {
          rawDocument = parseToml(text) as Record<string, unknown>;
        } catch {
          // Preserve opSettingsWriteRaw's canonical SETTINGS_BAD_TOML error.
          return this.settingsOp(() =>
            opSettingsWriteRaw(layer as WritableLayer, text, repoRoot),
          );
        }
        // With the local MCP store active, the file's MCP servers are no longer read: refuse a raw change to them.
        assertRawMcpServersUnchanged(layer, repoRoot, rawDocument);
        const rawPath = this.settingsOp(
          () => opSettingsRead(layer as WritableLayer, repoRoot).path,
        );
        const rawAffected = listWorkspaces({ archived: false }).filter(
          (candidate) => {
            if (!repoRoot) return layer === "user";
            if (layer === "workspace-local")
              return (
                personalWorkspaceRoot(candidate.path) ===
                personalWorkspaceRoot(repoRoot)
              );
            return (
              personalRepoRoot(candidate.repoRoot) ===
                nodePath.resolve(repoRoot) ||
              nodePath.resolve(candidate.path) === nodePath.resolve(repoRoot)
            );
          },
        );
        const rawChangesTerritory = rawAffected.some((candidate) => {
          const projected = opSettingsResolveWithOverride(
            candidate.path,
            candidate.repoRoot,
            { path: rawPath, doc: rawDocument },
          );
          const next =
            designDirectoryFromSettings(candidate.path, projected.effective) ??
            DEFAULT_DESIGN_DIRECTORY_NAME;
          return next !== designDirectoryNameFor(candidate.path);
        });
        if (rawChangesTerritory) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message:
              "The active Design directory cannot be changed in the raw settings editor.",
            remediation:
              "Use the structured Design settings so Zeros can update scoped Design capabilities safely.",
          });
        }
        return this.settingsOp(() =>
          opSettingsWriteRaw(layer as WritableLayer, text, repoRoot),
        );
      }
      // LOCAL-ONLY: the adopt wizard reads the user's home MCP config files
      // (Cursor / Claude / Codex / Factory), which can hold secrets — never
      // exposed to a remote client, and it runs on the desktop anyway.
      case "mcp.scanNative": {
        if (remote) {
          throw new GitError({
            code: "SETTINGS_REMOTE_KEY_DENIED",
            message: "Scanning other tools' MCP configs is desktop-only.",
          });
        }
        const scanRoots = Array.isArray(
          (params as { repoRoots?: unknown })?.repoRoots,
        )
          ? ((params as { repoRoots?: unknown[] }).repoRoots ?? []).filter(
              (r): r is string => typeof r === "string",
            )
          : [];
        return { sources: scanNativeMcpConfigs(undefined, scanRoots) };
      }
      case "mcp.resolveComposed": {
        // Read-only: the MERGED user-scope MCP registry (user + managed; a
        // repo's own repo-local servers are read directly off that layer by
        // the Customize tab's repo scope), each server tagged with the layer
        // it came from, for the Customize → MCP source badges.
        // Safe over the authenticated cloud bridge: the composed result carries
        // declarations and endpoint URLs, never OAuth/header vault values.
        // Legacy repoRoot/mainRepoRoot params are ignored.
        const r = resolveMcpServers();
        const direct = r.servers.map((s, i) => ({
          name: s.name,
          transport: s.transport,
          ...(s.transport !== "stdio"
            ? { url: s.url }
            : { command: s.command, ...(s.args ? { args: s.args } : {}), ...(s.cwd ? { cwd: s.cwd } : {}) }),
          source: r.sources[i]!,
        }));
        const gateway = r.gatewayBackends.map((b) => ({
          name: b.name,
          transport: b.transport ?? "http" as const,
          url: b.url,
          source: b.source,
          auth: b.auth,
          ...(b.clientId ? { oauth_client_id: b.clientId } : {}),
          ...(b.scopes ? { oauth_scopes: b.scopes } : {}),
        }));
        return { servers: [...direct, ...gateway], warnings: r.warnings };
      }
      case "providers.codex.manage": {
        if (remote || !hostLocalResources || !this.codexProviders) throw new Error("Provider settings are available on this device only.");
        const command = codexProviderCommand.safeParse(params);
        if (!command.success) throw new Error("Invalid provider settings.");
        return this.codexProviders(command.data);
      }
      // Gateway status is credential-free and shared with qualified cloud UI.
      case "tools.session.list":
      case "tools.session.inventory":
      case SCOPED_SESSION_INVENTORY_OP:
      case COUNTED_SESSION_INVENTORY_OP:
      case LABELED_SESSION_INVENTORY_OP:
      case REPOSITORY_SESSION_INVENTORY_OP: {
        const query = sessionToolQuerySchema.parse(params);
        const cwd = this.resolveSessionToolCwd(query.workspaceId, remote);
        if (!this.sessionToolAccess)
          throw new Error("Session tools are unavailable.");
        const read =
          op === "tools.session.list"
            ? this.sessionToolAccess.list
            : (this.sessionToolAccess.inventory ?? this.sessionToolAccess.list);
        const snapshot: SessionToolsInventorySnapshot = await read.call(
          this.sessionToolAccess,
          query.agentId,
          query.sessionId,
          cwd,
        );
        const result = op === "tools.session.inventory" ? legacySessionToolInventory(snapshot)
          : op === SCOPED_SESSION_INVENTORY_OP ? scopedSessionToolInventory(snapshot)
          : op === COUNTED_SESSION_INVENTORY_OP ? countedSessionToolInventory(snapshot)
          : op === LABELED_SESSION_INVENTORY_OP ? labeledSessionToolInventory(snapshot) : snapshot;
        return remote || !hostLocalResources
          ? {
              ...result,
              entries: result.entries.map((entry) => ({
                ...entry,
                canAuthenticate: false,
              })),
              ...(result.groups
                ? {
                    groups: result.groups.map((group) => ({
                      ...group,
                      entries: group.entries.map((entry) => ({
                        ...entry,
                        canAuthenticate: false,
                      })),
                    })),
                  }
                : {}),
            }
          : result;
      }
      case "tools.session.authenticate": {
        if (remote || !hostLocalResources)
          throw new Error(
            "Provider tool sign-in is available on the workspace host.",
          );
        const query = sessionToolAuthSchema.parse(params);
        const cwd = this.resolveSessionToolCwd(query.workspaceId, false);
        if (!this.sessionToolAccess)
          throw new Error("Session tools are unavailable.");
        return this.sessionToolAccess.authenticate(
          query.agentId,
          query.sessionId,
          cwd,
          query.toolId,
        );
      }
      case "mcp.saveServer":
      case "mcp.deleteServer": {
        if (remote || !hostLocalResources) throw new Error("Local MCP configuration must be saved on this device.");
        const input = op === "mcp.deleteServer" ? mcpDeleteInputSchema.parse(params) : mcpSaveInputSchema.parse(params);
        if (input.layer === "repo-local" && !input.repoRoot) throw new Error("Choose a project before saving.");
        if (input.repoRoot) {
          this.assertSettingsRepoRoot(input.repoRoot, false);
          input.repoRoot = personalRepoRoot(input.repoRoot);
          this.assertSettingsRepoRoot(input.repoRoot, false);
        }
        const writers = { commit: this.mcpCommit, serialize: this.mcpSerialize, store: this.mcpLocalStore };
        return "server" in input ? saveMcpServer(input, writers) : deleteMcpServer(input, writers);
      }
      // LOCAL-ONLY: Undo for a removed This computer server (local MCP store only).
      case "mcp.restoreServer": {
        if (remote || !hostLocalResources) throw new Error("Local MCP configuration must be saved on this device.");
        if (!this.mcpLocalStore) throw new Error("MCP settings are unavailable. Reconnect and try again.");
        return restoreStoredMcpServer(mcpRestoreInputSchema.parse(params), this.mcpLocalStore);
      }
      // LOCAL-ONLY: a Local chat's MCP toasts (B17); cloud chats read theirs from the transcript.
      case "mcp.chatNotices.list": {
        if (remote || !hostLocalResources) throw new Error("MCP chat notices are available on this device only.");
        return { notices: listMcpChatNotices(params) };
      }
      case "mcp.chatNotices.ack": {
        if (remote || !hostLocalResources) throw new Error("MCP chat notices are available on this device only.");
        return ackMcpChatNoticesOp(params);
      }
      case "mcp.chatNotices.retry": {
        if (remote || !hostLocalResources) throw new Error("MCP chat notices are available on this device only.");
        const { serverKey } = mcpChatNoticesRetrySchema.parse(params);
        return { retried: await retryMcpChatServer((await this.mcpGateways?.()) ?? [], serverKey) };
      }
      // LOCAL-ONLY: where each This computer server for every repository is off (D45, D85; local MCP store only).
      case "mcp.usedIn": {
        if (remote || !hostLocalResources) throw new Error("Local MCP configuration must be saved on this device.");
        return listStoredMcpUsedIn(mcpUsedInInputSchema.parse(params));
      }
      // LOCAL-ONLY: turn a This computer server off (or on again) for single repositories.
      case "mcp.setUsedIn": {
        if (remote || !hostLocalResources) throw new Error("Local MCP configuration must be saved on this device.");
        if (!this.mcpLocalStore) throw new Error("MCP settings are unavailable. Reconnect and try again.");
        return setStoredMcpUsedIn(mcpSetUsedInInputSchema.parse(params), this.mcpLocalStore);
      }
      // LOCAL-ONLY: the logo a This computer server shows (Cust-MCP-Add-flows #2; local MCP store only).
      case "mcp.setLogo": {
        if (remote || !hostLocalResources) throw new Error("Local MCP configuration must be saved on this device.");
        if (!this.mcpLocalStore) throw new Error("MCP settings are unavailable. Reconnect and try again.");
        return setStoredMcpLogo(mcpSetLogoInputSchema.parse(params), this.mcpLocalStore);
      }
      // LOCAL-ONLY, and not a remote write: secret values leave the vault only for the private host pipe.
      case "mcp.moveToCloud": {
        if (remote || !hostLocalResources) throw new Error("Local MCP configuration must be saved on this device.");
        if (!this.mcpLocalStore) throw new Error("MCP settings are unavailable. Reconnect and try again.");
        return moveStoredMcpServerToCloud(mcpMoveToCloudInputSchema.parse(params), this.mcpLocalStore);
      }
      // LOCAL-ONLY: a This computer sign-in server's accounts (Cust-MCP-Accounts).
      case "mcp.accounts":
      case "mcp.account": {
        if (remote || !hostLocalResources) throw new Error("Local MCP configuration must be saved on this device.");
        if (!this.mcpLocalStore) throw new Error("MCP settings are unavailable. Reconnect and try again.");
        return op === "mcp.accounts"
          ? listStoredMcpAccounts(mcpAccountsInputSchema.parse(params), this.mcpLocalStore)
          : changeStoredMcpAccount(mcpAccountInputSchema.parse(params), this.mcpLocalStore);
      }
      case "mcp.probe":
      case "mcp.cancelProbe": {
        if (remote || !hostLocalResources || !this.mcpProbe) throw new Error("Connection checks are unavailable on this device.");
        const root = optStr(params, "repoRoot");
        if (root) this.assertSettingsRepoRoot(root, false);
        return this.mcpProbe(params.server, (params.secrets ?? {}) as Record<string, unknown>, root ? personalRepoRoot(root) : undefined, reqStr(params, "requestId"), op === "mcp.cancelProbe");
      }
      // LOCAL-ONLY: Retry runs a saved command server once on this Mac and
      // replaces its last start failure. A paired or cloud client never starts a command here.
      case "mcp.runCommand":
      case "mcp.cancelRunCommand": {
        if (remote || !hostLocalResources || !this.mcpCommandRun) throw new Error("Command servers can be retried only on this Mac.");
        const root = optStr(params, "repoRoot");
        // Only a repository open in Zeros: its local settings name the command.
        if (root) this.assertSettingsRepoRoot(root, true);
        const name = op === "mcp.runCommand" ? reqStr(params, "name") : "";
        // The command and arguments Customize shows, so Retry never runs another same-named server.
        const command = optStr(params, "command");
        const args = Array.isArray(params.args) && params.args.length <= 256 && params.args.every((arg): arg is string => typeof arg === "string") ? params.args : undefined;
        return this.mcpCommandRun(name, root, reqStr(params, "requestId"), op === "mcp.cancelRunCommand", command !== undefined && args ? { command, args } : undefined);
      }
      // LOCAL-ONLY: start failures and the masked output of This computer's
      // servers. Output can name local paths, so no paired or cloud client reads it.
      case "mcp.serverLogs": {
        if (remote || !hostLocalResources) throw new Error("MCP logs are available only on this Mac.");
        return { servers: this.mcpServerLogs?.() ?? [] };
      }
      // LOCAL-ONLY (U1): how organization and Myself servers run in this Mac's
      // organization-owned Local workspaces, for Customize beside the cloud's last check.
      case "mcp.organizationStatus": {
        if (remote || !hostLocalResources) throw new Error("This computer's MCP status is available only on this Mac.");
        return { servers: this.mcpOrganizationStatus?.() ?? [] };
      }
      case "mcp.gateway.status": {
        const gw = await this.gatewayForScope(params, remote);
        return {
          running: gw?.running ?? false,
          error: this.gatewayErrorAccessor?.() ?? null,
          servers: gw?.getStatuses() ?? [],
          // The loopback address a server's own OAuth app registers (D33).
          ...(gw ? { callbackUrl: gw.callbackUrl } : {}),
        };
      }
      case "mcp.validateWorkingDirectory": {
        const directory = reqStr(params, "directory");
        const workspace = optStr(params, "workspace");
        if (workspace && remote && !isKnownRepoRoot(workspace)) throw new Error("Unknown workspace for MCP working directory.");
        // User-wide relative directories belong to the eventual chat workspace.
        // Validate them at admission; absolute and repo-scoped paths can be checked now.
        if (!workspace && !nodePath.isAbsolute(directory) && !directory.startsWith("~/") && directory !== "~") return { deferred: true };
        await validateMcpWorkingDirectory(directory, workspace ?? os.homedir());
        return { ok: true };
      }
      case "mcp.gateway.cancelAuth": {
        await (await this.gatewayForScope(params, remote))?.cancelAuthorization(reqStr(params, "server"));
        return { ok: true };
      }
      case "mcp.gateway.reconnect": {
        await (await this.gatewayForScope(params, remote))?.reconnect();
        return { ok: true };
      }
      case "mcp.gateway.setOAuthSecret": {
        const url = reqStr(params, "url");
        const clientId = reqStr(params, "clientId");
        const value = optStr(params, "value") ?? "";
        const parsed = new URL(url);
        if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || clientId.length > 4096 || value.length > 16384) throw new Error("Invalid MCP OAuth client configuration.");
        if (!this.gatewayOAuthSecretSetter) throw new Error("OAuth credential storage is unavailable.");
        await (await this.gatewayForScope(params, remote))?.cancelAuthorization();
        this.gatewayOAuthSecretSetter(url, clientId, value);
        return { ok: true };
      }
      case "mcp.gateway.authorize": {
        if (remote) {
          throw new GitError({
            code: "SETTINGS_REMOTE_KEY_DENIED",
            message: "MCP sign-in is desktop-only.",
          });
        }
        const gw = await this.gatewayForScope(params, remote);
        if (!gw) {
          throw new GitError({
            code: "MCP_GATEWAY_DOWN",
            message:
              "The MCP gateway isn't running — add an OAuth server first.",
          });
        }
        const accountId = optStr(params, "accountId");
        return { status: await gw.authorize(reqStr(params, "server"), accountId ? mcpAccountSignIn(accountId) : undefined) };
      }
      case "mcp.gateway.disconnect": {
        const gw = await this.gatewayForScope(params, remote);
        if (gw) await gw.disconnect(reqStr(params, "server"));
        return { ok: true };
      }
      case "mcp.gateway.beginAuth": {
        // Headless sign-in step 1 — return the authorization URL (no browser).
        // This is the cloud path: the renderer opens it on the user's device.
        const gw = await this.gatewayForScope(params, remote);
        if (!gw) {
          throw new GitError({
            code: "MCP_GATEWAY_DOWN",
            message: "The MCP gateway isn't running.",
          });
        }
        const accountId = optStr(params, "accountId");
        if (accountId && remote) throw new Error("Signing in another account is desktop-only.");
        return await gw.beginAuthorize(reqStr(params, "server"), accountId ? mcpAccountSignIn(accountId) : undefined);
      }
      case "mcp.gateway.completeAuth": {
        // Headless sign-in step 2 — finish with the pasted code/URL.
        const gw = await this.gatewayForScope(params, remote);
        if (!gw) {
          throw new GitError({
            code: "MCP_GATEWAY_DOWN",
            message: "The MCP gateway isn't running.",
          });
        }
        return {
          status: await gw.completeAuthorize(
            reqStr(params, "server"),
            reqStr(params, "code"),
          ),
        };
      }
      case "mcp.gateway.setHeaderSecret": {
        // The value transits the authenticated bridge once, then lives only in
        // the engine vault. It is never written to settings or returned to any
        // renderer, which gives local and cloud workspaces the same flow.
        this.gatewayHeaderSecretSetter?.(
          reqStr(params, "url"),
          reqStr(params, "headerName"),
          reqStr(params, "value"),
        );
        return { ok: true };
      }
      // LOCAL-ONLY (not on any remote allowlist): this Mac's Cursor CLI config.
      case "cursor.credit.read":
        return readCursorCommitCredit();
      case "cursor.credit.write": {
        const enabled = (params as { enabled?: unknown } | undefined)?.enabled;
        if (typeof enabled !== "boolean")
          throw new GitError({ code: "VALIDATION_FAILED", message: "cursor.credit.write requires a boolean `enabled`." });
        return writeCursorCommitCredit(enabled).catch((error: unknown) => {
          if (error instanceof SyntaxError)
            throw new GitError({ code: "VALIDATION_FAILED", message: "Cursor's config file isn't valid JSON. Fix it, then try again." });
          throw error;
        });
      }
      // LOCAL-ONLY (not on any remote allowlist): one-time import of the
      // renderer's legacy localStorage settings into the TOML files.
      case "settings.migrateLegacy": {
        return this.settingsOp(() =>
          opSettingsMigrateLegacy((params ?? {}) as MigrateLegacyInput),
        );
      }
      // LOCAL-ONLY (not on any remote allowlist): notices about this Mac's own settings files. The renderer names a
      // notice by id; the file and the change it applies come from the engine's own record, never from the client.
      case "settings.notices.list": {
        return { notices: listSettingsNotices() };
      }
      case "settings.notices.shown": {
        markSettingsNoticeShown(reqStr(params, "id"));
        return { ok: true };
      }
      case "settings.notices.apply": {
        try {
          applySettingsNoticeChange(reqStr(params, "id"));
        } catch (error) {
          if (error instanceof SettingsNoticeError) throw new GitError({ code: "VALIDATION_FAILED", message: error.message });
          throw error;
        }
        return { ok: true };
      }
      // ── Chats (sidebar list). Not a restriction-gated write: a chat is the
      // user's own metadata and a remote client edits its list freely (it would
      // be absurd to prompt the desktop on every chat title change). So these
      // are deliberately NOT in WRITE_OPS — direct for local AND remote. ──
      case "chats.list": {
        const read = () => {
          const chats = withChatLineage(listChats());
          return {
            chats: remote ? this.redactChatsForRemote(chats) : chats,
            // A full list cannot represent deletions by itself. Pair it with the
            // complete tombstone set so a renderer's instant boot cache never
            // resurrects a chat deleted while that renderer was offline.
            chatDeletions: tombstonesSince("chat", 0),
          };
        };
        return read();
      }
      // What names an Untitled chat (desktop only: relay clients are refused
      // by the deny-by-default remote gate, which does not list this op).
      case "chats.titleSeeds": {
        const ids = Array.isArray(params.chatIds) ? params.chatIds.filter((id): id is string => typeof id === "string") : [];
        return { seeds: chatTitleSeeds(ids.slice(0, 50)) };
      }
      case "chats.summariesForFolder": {
        const exclude = optStr(params, "excludeChatId");
        const summaries = summariesForFolder(reqStr(params, "folder"), exclude);
        // Each summary carries its chat's `folder` — redact it for remote too.
        return {
          summaries: remote ? this.redactChatsForRemote(summaries) : summaries,
        };
      }
      // ── Incremental delta sync. `db.head` returns the
      // current global rev — a client's cursor right after a full load. `db.pull`
      // returns only what changed after the cursor: chats with rev > since +
      // tombstoned (deleted) chat ids. Both are reads. ──
      case "db.head":
        return { rev: headRev() };
      case "db.pull": {
        const since = optNum(params, "since") ?? 0;
        const chats = withChatLineage(listChatsSince(since));
        const visibleChats = remote ? this.redactChatsForRemote(chats) : chats;
        // The MESSAGE half of delta sync: transcript rows changed since the
        // cursor + chats whose transcript was cleared/truncated (msgreset
        // tombstones → the client re-windows them). On a remote client, drop any
        // whose chat lives in a remote-restricted workspace so a hidden
        // transcript never leaks via the delta; the common (no-restriction) path
        // keeps everything.
        let messages = listChatMessagesSince(since);
        let messageResets = tombstonesSince("msgreset", since);
        // If the message half hit its cap, rows past it are not in this
        // pull — so advance the cursor only to the last delivered rev, never to
        // the global head, or the client skips every capped message forever.
        // Compute the cap rev from the UNFILTERED rows (what the DB returned),
        // before the remote-restriction filter trims the visible subset.
        const capped = messages.length >= CHAT_MESSAGE_DELTA_CAP;
        const pullRev =
          capped && messages.length > 0
            ? Math.min(headRev(), messages[messages.length - 1].rev)
            : headRev();
        if (remote) {
          messages = messages.filter(
            (m) => !this.remoteChatRestricted(m.chatId),
          );
          messageResets = messageResets.filter(
            (id) => !this.remoteChatRestricted(id),
          );
        }
        return {
          rev: pullRev,
          chats: visibleChats,
          chatDeletions: tombstonesSince("chat", since),
          messages,
          messageResets,
        };
      }
      case "chats.upsert": {
        const c = coerceChatRow(params.chat);
        const writer = !remote && opts.transcriptWriter?.();
        const save = () => c ? upsertChat(remote ? preserveHostOnlyFields(c) : preserveProviderIdentity(c)) : null;
        const titled = writer && c ? saveLocalChats(writer, [c], save) : save();
        if (titled) refreshWorktreeSeed(titled);
        // A workspace that just took this chat's title is a workspace change.
        return titled ? { ok: true, workspaceIds: [titled] } : { ok: true };
      }
      // LOCAL-ONLY (not on any remote allowlist): Add child session. The row
      // and its Local orchestration link land together, so the first pull
      // already nests the child under its parent.
      case "chats.createChild": {
        if (remote) throw new Error("Child sessions are created on this Mac.");
        const c = coerceChatRow(params.chat);
        const parentChatId = reqStr(params, "parentChatId");
        if (!c || c.id === parentChatId) throw new Error("Invalid child session.");
        if (c.folder.startsWith("cloud://")) throw new Error("Child sessions are Local only.");
        const parent = getChat(parentChatId);
        if (parent && parent.folder !== c.folder) throw new Error("The parent session is in another workspace.");
        const link = insertLocalLink({ chatId: c.id, parentChatId });
        if (link.parentChatId !== parentChatId) throw new Error("That session already has a parent.");
        const titled = upsertChat(preserveProviderIdentity(c));
        if (titled) refreshWorktreeSeed(titled);
        return {
          ok: true,
          parentChatId: link.parentChatId,
          rootChatId: link.rootChatId,
          ...(titled ? { workspaceIds: [titled] } : {}),
        };
      }
      case "chats.setComposerMode": {
        const mode = reqStr(params, "mode");
        if (mode !== "code" && mode !== "design")
          throw new Error("Composer mode must be code or design.");
        const expectedRevision = params.expectedRevision;
        if (expectedRevision !== undefined &&
          (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0))
          throw new Error("Composer mode revision must be a nonnegative safe integer.");
        const chatId = reqStr(params, "chatId");
        let chat = getChat(chatId);
        if (!chat && !wasChatDeleted(chatId)) {
          if (expectedRevision !== undefined && expectedRevision !== 0)
            throw new Error("Composer mode changed. Reload the conversation.");
          const initial = coerceChatRow(params.initialChat);
          if (initial?.id === chatId && initial.folder === reqStr(params, "folder") && !initial.archived && initial.kind !== "terminal") {
            upsertChat(remote ? preserveHostOnlyFields(initial) : preserveProviderIdentity(initial));
            chat = getChat(chatId);
          }
        }
        if (!chat || chat.folder !== reqStr(params, "folder"))
          throw new Error("The conversation workspace changed.");
        return setChatComposerMode(chatId, mode, expectedRevision as number | undefined);
      }
      case "chats.delete": {
        const id = reqStr(params, "id");
        if (!remote && optBool(params, "ifUnused")) {
          return this.withChatsStopped([id], opts.withConversationMutation, () =>
            deleteChatIfUnused(id, optBool(params, "draft") ?? false) ? { ok: true } : { ok: true, archived: true });
        }
        // GC the chat's hidden turn/reset snapshot refs + its turn rows before
        // the chat row goes — deleteChat doesn't cascade (turns has no FK), so
        // without this a deleted chat leaks its rows AND its pinned git commits.
        const loc = getChatLocation(id);
        await this.releaseChatTools(id, loc?.workspaceId);
        if (loc?.folder) await deleteAllChatSnapshotRefs(loc.folder, id);
        deleteTurnsForChat(id);
        deleteChat(id);
        return { ok: true };
      }
      case "chats.clearProviderIdentity": {
        const chatId = reqStr(params, "chatId");
        const agentId = reqStr(params, "agentId");
        const resumeId = reqStr(params, "resumeId");
        return {
          ok: clearChatProviderIdentity(chatId, agentId, resumeId),
        };
      }
      case "chats.bulkUpsert": {
        const raw = Array.isArray(params.chats) ? params.chats : [];
        const rows = raw
          .map(coerceChatRow)
          .filter((c): c is ChatRow => c !== null)
          .map((c) =>
            remote ? preserveHostOnlyFields(c) : preserveProviderIdentity(c),
          );
        const writer = !remote && opts.transcriptWriter?.();
        const titled = writer ? saveLocalChats(writer, rows, () => bulkUpsertChats(rows)) : bulkUpsertChats(rows);
        for (const workspaceId of titled) refreshWorktreeSeed(workspaceId);
        return titled.length > 0 ? { ok: true, workspaceIds: titled } : { ok: true };
      }
      // ── Transcript reads; the engine persists on emit. ──
      case "messages.rowPart":
        return readRowPart(reqStr(params, "chatId"), reqStr(params, "msgId"), reqStr(params, "epoch"),
          reqNum(params, "after"), reqNum(params, "offset"));
      case "messages.window":
      case "messages.windowOlder": {
        const chatId = reqStr(params, "chatId");
        const limit = Math.min(optNum(params, "limit") ?? 200, WINDOW_MAX_ROWS);
        if (op === "messages.windowOlder" && params.probe === true) {
          const header = previousMessageHeader(chatId, reqStr(params, "beforeMsgId"));
          return { messages: header ? [header] : [] };
        }
        const budget = new TranscriptPage();
        if (op === "messages.window" && params.localToolId !== undefined && opts.hostLocalResources && !opts.remote) {
          const row = windowToolMessage(chatId, reqStr(params, "localToolId"));
          if (!row) return { messages: [] };
          budget.include(row);
          return budget.finish([row]);
        }
        const page = op === "messages.window"
          ? windowChatMessagesPage(chatId, limit, optNum(params, "before"), budget.include)
          : { messages: windowOlderChatMessages(chatId, limit, reqStr(params, "beforeMsgId"), budget.include) };
        const opening = page.turnOpening;
        const rows = opening ? [opening, ...page.messages] : page.messages;
        const bounded = budget.finish(page.messages, opening);
        // Keep the original projection of a row being fetched in pieces.
        // Other rows retain the existing legacy attachment migration.
        if (bounded.at || !rows.some(row => payloadNeedsLegacyImageMigration(row.payload))) return bounded;
        const folder = this.legacyImageMigrationCwd(chatId);
        if (!folder) return bounded;
        const migrated = await externalizeLegacyMessageImages({ cwd: folder, chatId, rows });
        return opening
          ? { messages: migrated.slice(1), turnOpening: migrated[0] }
          : { messages: migrated };
      }
      // The checkpoint rail's index of every prompt (id, time, opening text).
      case "messages.prompts":
        return { prompts: listChatPromptIndex(reqStr(params, "chatId")) };
      // Import legacy transcripts into the engine so the web sees a chat's full
      // history. The user's
      // own data; idempotent (upsert by msg_id). The messages.import op is
      // remote-reachable (REMOTE_METADATA_OPS) and explicitly bounded — see the import
      // case below.
      case "messages.search": {
        const limit = Math.min(optNum(params, "limit") ?? 50, 500);
        // A remote client may search only within a single chat/folder it
        // scopes to. An unscoped remote search returns nothing. CRUCIALLY the
        // scope is now PASSED to searchMessages (it was previously checked then
        // discarded, so a scoped remote query still matched the WHOLE corpus).
        // Results are additionally filtered to drop any remote-restricted chat.
        const chatId = optStr(params, "chatId");
        const folder = optStr(params, "folder");
        const scope = chatId ?? folder;
        const read = () => {
          if (remote && !scope) return { hits: [] };
          // The palette names every chat it can open and shows one row for each.
          if (!scope && Array.isArray(params.chatIds)) {
            const chatIds = params.chatIds.filter((id): id is string => typeof id === "string");
            return { hits: searchChats(reqStr(params, "query"), limit, chatIds) };
          }
          let hits = searchMessages(reqStr(params, "query"), limit, { chatId, folder });
          if (remote) hits = hits.filter((h) => !this.remoteChatRestricted(h.chatId));
          return { hits };
        };
        return read();
      }
      case "messages.clear":
        return { cleared: clearChatMessages(reqStr(params, "chatId")) };
      case "messages.truncateFrom":
        return {
          removed: truncateChatMessagesFrom(
            reqStr(params, "chatId"),
            reqStr(params, "fromMsgId"),
          ),
        };
      case "messages.import": {
        const chatId = reqStr(params, "chatId");
        const raw = Array.isArray(params.messages) ? params.messages : [];
        // messages.import is remote-reachable through REMOTE_METADATA_OPS. Bound
        // the batch, require the target chat to exist, and validate each row's
        // payload is JSON (it's later JSON.parsed for FTS + rendered) so a paired
        // device can't grow the table with unbounded / un-parseable junk.
        if (raw.length > 5000) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: "messages.import: batch too large (max 5000 messages)",
          });
        }
        if (remote && !listChats().some((c) => c.id === chatId)) {
          throw new GitError({
            code: "WORKSPACE_NOT_FOUND",
            message: "messages.import: unknown chat",
          });
        }
        const rows = raw
          .map((m) => {
            const o = (m ?? {}) as Record<string, unknown>;
            const msgId = typeof o.msgId === "string" ? o.msgId : "";
            const payload = typeof o.payload === "string" ? o.payload : "";
            if (!msgId || !payload || payload.length > 1_000_000) return null;
            try {
              JSON.parse(payload); // FTS + renderer require valid JSON
            } catch {
              return null;
            }
            return {
              msgId,
              kind: typeof o.kind === "string" ? o.kind : "",
              payload,
              createdAt: typeof o.createdAt === "number" ? o.createdAt : 0,
            };
          })
          .filter((m): m is NonNullable<typeof m> => m !== null);
        upsertChatMessagesBulk(chatId, rows);
        return { ok: true, imported: rows.length };
      }
      case "workspace.get": {
        if (params.archiveCheck === true && hostLocalResources)
          await checkWorkspaceArchive({ workspaceId: reqStr(params, "workspaceId"), stashUncommitted: true, ...archiveAnswers(params) });
        const ws = getWorkspace(reqStr(params, "workspaceId"));
        if (!remote) void driveFolders()?.open(ws.id, ws.path);
        return ws;
      }
      case "workspace.rename": {
        if (!hostLocalResources) {
          throw new GitError({ code: "REMOTE_RESTRICTED", message: "Rename this Local workspace on its Mac." });
        }
        const workspaceId = reqStr(params, "workspaceId");
        const parsed = parseWorkspaceDisplayName(reqStr(params, "title"));
        if ("error" in parsed) throw new GitError({ code: "VALIDATION_FAILED", message: parsed.error });
        const { title } = parsed;
        const workspace = getWorkspaceById(workspaceId);
        if (!workspace || workspace.archivedAt != null || workspace.placement === "cloud") {
          throw new GitError({ code: "WORKSPACE_NOT_FOUND", message: "The Local workspace is unavailable." });
        }
        if (workspace.title !== title) {
          updateWorkspace(workspaceId, { title });
          refreshWorktreeSeed(workspaceId);
        }
        return { ok: true, title };
      }
      case "workspace.baseRefresh":
        if (remote) throw new GitError({ code: "REMOTE_RESTRICTED", message: "Base refresh is only available on this computer." });
        return workspaceBaseRefresh(reqStr(params, "workspaceId"), reqStr(params, "receipt"), optBool(params, "retry") ?? false, optBool(params, "shown"));
      case "workspace.lifecycleStatus":
        return getWorkspaceLifecycleStatus(reqStr(params, "workspaceId"));
      case "workspace.createFromBranchStatus":
        return getCreateWorkspaceFromBranchStatus({
          repoRoot: reqStr(params, "repoRoot"),
          repoSlug: reqStr(params, "repoSlug"),
          branchName: reqStr(params, "branchName"),
        });
      case "file.tree": {
        if (params.includeIgnored === true) {
          // Inclusive mention search has the same local-only boundary as
          // file.ignored: ignored folders may contain other private worktrees.
          if (remote)
            throw new GitError({
              code: "REMOTE_RESTRICTED",
              message: "Ignored files can only be listed from the desktop app.",
            });
          const cwd = this.resolveReadCwd(
            reqStr(params, "workspaceId"),
            remote,
          );
          return {
            files: await listWorkspaceFiles(cwd, optNum(params, "limit"), {
              includeIgnored: true,
              query: optStr(params, "query"),
              mentionRevision: optStr(params, "mentionRevision"),
            }),
          };
        }
        const cwd = this.resolveReadCwd(reqStr(params, "workspaceId"), remote);
        const listing =
          params.includeDesignDirectories === true
            ? await listWorkspaceFilesWithDesign(cwd, optNum(params, "limit"))
            : { files: await listWorkspaceFiles(cwd, optNum(params, "limit")) };
        const files = remote
          ? listing.files.filter((f) => !isSensitiveRepoPath(f))
          : listing.files;
        // Hide credential/secret files from a remote client even if they're
        // tracked (the .gitignore-respect in ls-files only hides ignored ones).
        return {
          ...listing,
          files,
          ...("designDirectories" in listing && remote
            ? {
                designDirectories: listing.designDirectories?.filter(
                  (directory) =>
                    files.some((file) => file.startsWith(`${directory}/`)),
                ),
              }
            : {}),
        };
      }
      case "file.search": {
        if (remote)
          throw new GitError({
            code: "REMOTE_RESTRICTED",
            message: "Files can only be searched from the desktop app.",
          });
        const request = FileSearchParamsSchema.safeParse(params);
        if (!request.success)
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: `Invalid file search: ${request.error.issues[0]?.message}`,
          });
        try {
          return await this.fileSearches.page(request.data);
        } catch (error) {
          if ((error as { code?: unknown }).code !== FILE_SEARCH_ENDED_CODE) throw error;
          throw new GitError({ code: FILE_SEARCH_ENDED_CODE, message: (error as Error).message });
        }
      }
      // ── Files tab: the .gitignore'd entries file.tree deliberately omits.
      // Separate from the inclusive mention search: the tree expands ignored
      // directories on demand. LAZY: no `dir` returns the collapsed
      // ignored roots (~8 rows), `dir` returns one level inside one of them.
      //
      // Paired-host relay denial is explicit, because the
      // reasoning is easy to lose. With `dir` this is a one-level directory
      // enumerator over the worktree, and .gitignore is exactly the boundary it
      // stops honouring. That boundary was load-bearing for remote clients in a
      // way a path denylist cannot replace: `.conductor/` is gitignored and
      // holds SIBLING WORKTREES, so a remote client authorised for one
      // workspace could walk into another one's checkout — around the
      // remote-restriction list entirely — and no per-entry name filter would
      // notice, because none of those paths look sensitive. The desktop app is
      // the operator's own machine and already reads these files freely.
      // Qualified VMs instead use private-path and nested-owner checks. ──
      case "file.ignored": {
        if (remote) {
          throw new GitError({
            code: "REMOTE_RESTRICTED",
            message: "Ignored files can only be listed from the desktop app.",
          });
        }
        const cwd = this.resolveReadCwd(reqStr(params, "workspaceId"), remote);
        const directory = optStr(params, "dir");
        const entries = await listIgnoredEntries(cwd, directory);
        return {
          entries: entries,
        };
      }
      case "file.read": {
        const cwd = this.resolveReadCwd(reqStr(params, "workspaceId"), remote);
        const rel = reqStr(params, "path");
        if (remote && isSensitiveRepoPath(rel)) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message:
              "refusing to read a secret/credential file over a remote connection",
          });
        }
        if (params.blob !== undefined) return readBlobImage(cwd, rel, params.blob, { remote });
        // readWorkspaceFile re-checks the RESOLVED + realpath target so a
        // collapsing path ('.env/.') or an innocuously-named symlink can't leak.
        const read = readWorkspaceFile(cwd, rel, { remote, includeVideo: params.includeVideo === true, streamMedia: params.streamMedia === true, encoding: optStr(params, "encoding") });
        // Design ownership is presentation here. A malformed local manifest
        // must not block reading the source needed to repair it.
        try {
          const isDesignPath = makeDesignPathRecognizer(cwd, activeDesignDirectoryNameFor(cwd));
          return isDesignPath(rel)
            ? { ...read, designPath: true } : read;
        } catch (error) {
          if (remote) throw error;
          const normalized = normalizeRepoMutationPath(rel);
          const roots = await stickyRecognizedDesignDirectories(cwd);
          return normalized && roots.some(root => normalized.startsWith(`${root}/`))
            ? { ...read, designPath: true } : read;
        }
      }
      case "file.lfsState": {
        if (remote) throw new GitError({ code: "REMOTE_RESTRICTED", message: "Git LFS files are only fetched on this computer." });
        const file = normalizeRepoMutationPath(reqStr(params, "path"));
        return { state: file ? await lfsFileState(this.resolveReadCwd(reqStr(params, "workspaceId"), remote), file, optBool(params, "retry") ?? false) : "ready" };
      }
      case "file.readRange": {
        const cwd = this.resolveReadCwd(reqStr(params, "workspaceId"), remote);
        return readWorkspaceMediaRange(cwd, params, remote);
      }
      case "file.write": {
        const targetWorkspaceId = reqStr(params, "workspaceId");
        const cwd = this.resolveReadCwd(targetWorkspaceId, remote);
        const rel = reqStr(params, "path");
        const encoded = encodedSave(params);
        const content = encoded ? encoded.encodedText : params.content;
        if (typeof content !== "string") {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: "file.write requires string content",
          });
        }
        const expectedContent = params.expectedContent;
        if (expectedContent !== undefined && typeof expectedContent !== "string") {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: "file.write expectedContent must be text",
          });
        }
        const writePaths = [rel];
        for (const candidate of writePaths.filter(candidate => normalizeRepoMutationPath(candidate)?.endsWith("/design.toml"))) {
          let claimsDesign: boolean;
          try {
            claimsDesign = parseDesignManifest(content) !== null;
          } catch {
            claimsDesign = true;
          }
          if (claimsDesign && (remote || !await isExistingDesignManifest(cwd, candidate)))
            throw new GitError({
              code: "VALIDATION_FAILED",
              message:
                "Create or update Design manifests through Zeros Settings or the Design API.",
            });
        }
        // Native source repair remains available while canvas/manifest JSON
        // cannot parse. Registration creation and private lifecycle state are
        // still owned by Settings, independent of the composer tag.
        if (remote) {
          await assertNoDesignPathWrites(targetWorkspaceId, writePaths, "editing", cwd);
        } else if (writePaths.some(candidate => {
          const normalized = normalizeRepoMutationPath(candidate);
          return normalized && (normalized.startsWith(".zeros/design/") ||
            normalized === ".zeros/design-dir.toml" ||
            (normalized.endsWith("/.zeros-canvas.json") && !fs.existsSync(nodePath.resolve(cwd, candidate))));
        })) {
          throw new GitError({ code: "VALIDATION_FAILED", message: "Use Zeros Settings to create or migrate Design registration." });
        }
        if (remote && isSensitiveRepoPath(rel)) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message:
              "refusing to write a secret/credential file over a remote connection",
          });
        }
        // writeWorkspaceFile re-checks the RESOLVED + realpath target (lexical
        // containment + symlink-escape + secret denylist) — the SAME boundary as
        // file.read — and writes atomically (tmp + rename) so a crash can't
        // truncate the file. Expected text makes it refuse a file that changed.
        return writeWorkspaceFile(cwd, rel, content, {
          remote,
          ...(expectedContent !== undefined ? { expectedContent } : {}),
          ...(encoded ? { encoding: encoded.encoding, convert: encoded.convert } : {}),
        });
      }
      case "attachment.write": {
        const cwd = this.resolveReadCwd(reqStr(params, "workspaceId"), remote);
        try {
          return await transferContextAttachment(cwd, params, {
            allowNativeSource: !remote && hostLocalResources,
            allowLocalGitExclude: !remote,
          });
        } catch (error) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // ── Context graph (the Context tab's canvas) ──────────
      // Desktop-only, by explicit refusal like `file.ignored`: context material
      // is private to the desktop and never crosses a remote connection.
      case "context.graph.list": {
        if (remote) {
          throw new GitError({
            code: "REMOTE_RESTRICTED",
            message: "The context graph can only be read from the desktop app.",
          });
        }
        const cwd = this.resolveReadCwd(reqStr(params, "workspaceId"), remote);
        return listContextGraph(cwd);
      }
      case "context.graph.scaffold": {
        if (remote) {
          throw new GitError({
            code: "REMOTE_RESTRICTED",
            message:
              "The context graph can only be scaffolded from the desktop app.",
          });
        }
        const cwd = this.resolveReadCwd(reqStr(params, "workspaceId"), remote);
        return ensureContextGraph(cwd);
      }
      // Retired with the shared scope. The name stays so an older client
      // gets an explicit answer instead of an unknown-operation failure.
      case "context.graph.setShared":
        throw new GitError({
          code: "VALIDATION_FAILED",
          message:
            "Sharing context attachments is no longer supported. Commit files from .context yourself if you want them in Git.",
        });

      // ── Read: git ─────────────────────────────────────────
      case "git.status": {
        const result = await status(reqStr(params, "workspaceId"), {
          paths: optStrArr(params, "paths"),
          includeTracking: optBool(params, "includeTracking"),
          includeSummary: optBool(params, "includeSummary"),
          includeFirstPush: optBool(params, "includeFirstPush"),
        });
        if (!remote) return result;
        // (#1) Mirror the file.tree/read/diff secret boundary: a remote client
        // must not ENUMERATE secret file paths via status either — `-uall` now
        // lists every untracked file individually, so an untracked secrets/.env
        // would otherwise leak its path. Filter sensitive entries (path +
        // rename oldPath) from every bucket.
        const safe = (f: { path: string; oldPath?: string }) =>
          !isSensitiveRepoPath(f.path) &&
          !(f.oldPath && isSensitiveRepoPath(f.oldPath));
        return {
          ...result,
          staged: result.staged.filter(safe),
          unstaged: result.unstaged.filter(safe),
          conflicted: result.conflicted.filter(safe),
          untracked: result.untracked.filter((p) => !isSensitiveRepoPath(p)),
        };
      }
      case "git.changeCounts":
        // Counts must describe the same rows this client can actually see. Do
        // the remote secret filtering before counting inside the engine; never
        // return the underlying path sets over the bridge.
        return changeCounts(
          reqStr(params, "workspaceId"),
          remote
            ? (path, oldPath) =>
                !isSensitiveRepoPath(path) &&
                !(oldPath && isSensitiveRepoPath(oldPath))
            : undefined,
        );
      case "git.changeLineCounts":
        // Read: the ± line pair for the same All Changes comparison. Same
        // boundary as git.changeCounts — filter inside the engine so a remote
        // client's totals never measure a file its own lists hide.
        return changeLineCounts(
          reqStr(params, "workspaceId"),
          remote
            ? (path, oldPath) =>
                !isSensitiveRepoPath(path) &&
                !(oldPath && isSensitiveRepoPath(oldPath))
            : undefined,
        );
      case "git.hasChanges":
        // Read: exact All Changes net state. Gates Create PR without enabling
        // it for a cancelling index/worktree pair. No sensitive data (just a
        // boolean), so no remote filtering is needed.
        return {
          hasChanges: await hasWorkspaceChanges(reqStr(params, "workspaceId")),
        };
      case "git.diff": {
        const filePath = optStr(params, "filePath");
        const oldFilePath = optStr(params, "oldFilePath");
        // (#4) git.diff returns file CONTENT (hunks). For a remote client,
        // refuse an explicit secret path and filter secret files out of a
        // whole-tree diff — the same boundary as file.read.
        if (
          remote &&
          ((filePath && isSensitiveRepoPath(filePath)) ||
            (oldFilePath && isSensitiveRepoPath(oldFilePath)))
        ) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message:
              "refusing to diff a secret/credential file over a remote connection",
          });
        }
        const history =
          params.history === undefined
            ? null
            : changesHistorySchema.safeParse(params.history);
        if (history && !history.success) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: "Invalid Changes history selection",
          });
        }
        const options = {
          workspaceId: reqStr(params, "workspaceId"),
          filePath,
          oldFilePath,
          against: optStr(params, "against") as
            | "index"
            | "HEAD"
            | "main"
            | undefined,
          // Generalized comparison ("All changes" vs a base branch). mode:'refs'
          // base/head are caller refs — assertSafeGitRef-guarded in diffRangeArgs
          // before they reach the git argv. An unknown mode falls through to a
          // safe default in the engine.
          mode: optStr(params, "mode") as DiffMode | undefined,
          base: optStr(params, "base"),
          head: optStr(params, "head"),
          rawPatch: params.rawPatch === true,
          patchOnly: params.patchOnly === true,
          fullContext: params.fullContext === true,
          ignoreWhitespace: params.ignoreWhitespace === true,
          summaryLimit: optNum(params, "summaryLimit"),
        };
        const result = history?.success
          ? await historyDiff(options, history.data)
          : await diff(options);
        if (remote) {
          result.hunks = filterSecretHunks(result.hunks);
          if (result.files) result.files = filterSecretFiles(result.files);
          // rawPatch returns a whole-tree multi-file patch (file CONTENT) — apply
          // the same per-section secret filter as git.show, or it would leak a
          // secret file's contents in the raw text.
          if (typeof result.patch === "string") {
            result.patch = filterSecretPatch(result.patch);
          }
        }
        return result;
      }
      case "git.show": {
        // git.show returns file CONTENT — a `files` enumeration AND a raw
        // multi-file `patch`. It takes a `sha` (assertSafeGitRef-guarded in
        // showCommit), not a `filePath`, so there's no single path to refuse up
        // front; instead we filter the WHOLE commit for a remote client with the
        // shared fail-closed helpers (same boundary as git.diff/git.status).
        const result = await showCommit(
          reqStr(params, "workspaceId"),
          reqStr(params, "sha"),
        );
        if (!remote) return result;
        return {
          files: filterSecretFiles(result.files),
          patch: filterSecretPatch(result.patch),
        };
      }
      case "git.blame": {
        // Blame carries no file content, but a remote client gets nothing
        // about a secret file: the same path boundary as file.read and git.diff.
        const filePath = reqStr(params, "filePath");
        if (remote && isSensitiveRepoPath(filePath)) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message:
              "refusing to blame a secret/credential file over a remote connection",
          });
        }
        return blame(reqStr(params, "workspaceId"), filePath);
      }
      case "git.log":
        return {
          commits: await log({
            workspaceId: reqStr(params, "workspaceId"),
            limit: optNum(params, "limit"),
            since: optNum(params, "since"),
            skip: optNum(params, "skip"),
            ref: optStr(params, "ref"),
            base: optStr(params, "base"),
          }),
        };
      case "git.branches":
        return { branches: await listBranches(reqStr(params, "workspaceId")) };
      case "git.remoteBranches":
        return {
          branches: await listRemoteBranches(reqStr(params, "workspaceId")),
        };
      case "git.repoBranchCatalog": {
        // Repo page Git dropdowns — repoRoot-scoped (no workspace exists yet).
        // Same clamp as gh.repoOwnerAvatar: only repos the owner opened. A
        // remote client never triggers a host-side network fetch (read-only
        // parity with the other remote git reads).
        const repoRoot = reqStr(params, "repoRoot");
        if (!isKnownRepoRoot(repoRoot)) {
          throw new GitError({
            code: "WORKSPACE_NOT_FOUND",
            message: "That repository isn't open in Zeros.",
          });
        }
        return repoBranchCatalog({
          repoRoot,
          remote: optStr(params, "remote"),
          fetch: remote ? false : (optBool(params, "fetch") ?? false),
        });
      }

      // ── Write: git (restriction-gated for remote clients (trusted device; no per-op prompt)) ─────
      case "git.stage": {
        const workspaceId = reqStr(params, "workspaceId");
        const paths = strArr(params, "paths");
        assertLiteralGitMutationPaths(paths, "Staging");
        this.resolveReadCwd(workspaceId, remote);
        await stagePaths({ workspaceId, paths });
        return { ok: true };
      }
      case "git.unstage": {
        const workspaceId = reqStr(params, "workspaceId");
        const paths = strArr(params, "paths");
        assertLiteralGitMutationPaths(paths, "Unstaging");
        this.resolveReadCwd(workspaceId, remote);
        await unstagePaths({
          workspaceId,
          paths,
        });
        return { ok: true };
      }
      case "git.discard": {
        // discardFiles resolves the worktree server-side from workspaceId and
        // runs `git restore --worktree -- <paths>` (git's `--` confines paths to
        // the repo). In WRITE_OPS, so a remote client is restriction-gated.
        const workspaceId = reqStr(params, "workspaceId");
        const paths = strArr(params, "paths");
        assertLiteralGitMutationPaths(paths, "Discarding");
        this.resolveReadCwd(workspaceId, remote);
        if (remote) await assertNoDesignPathWrites(
          workspaceId,
          paths,
          "discarding",
          this.resolveReadCwd(workspaceId, remote),
        );
        await discardFiles({ workspaceId, paths });
        return { ok: true };
      }
      case "git.commit": {
        const workspaceId = reqStr(params, "workspaceId");
        const files = Array.isArray(params.files)
          ? strArr(params, "files")
          : undefined;
        // Managed Git snapshots explicitly staged Code and Design together.
        // Explicit local file/patch/discard actions use the same checkout.
        this.resolveReadCwd(workspaceId, remote);
        if (files) assertLiteralGitMutationPaths(files, "Committing");
        return commit({
          workspaceId,
          message: reqStr(params, "message"),
          files,
          amend: optBool(params, "amend") ?? false,
          authority: "workspace",
        });
      }
      case "git.push":
        return push({
          workspaceId: reqStr(params, "workspaceId"),
          setUpstream: optBool(params, "setUpstream"),
          force: optBool(params, "force") ?? false,
          remote: optStr(params, "remote"),
          firstCommitTo: optStr(params, "firstCommitTo"),
        });
      case "git.pull":
        return pull({
          workspaceId: reqStr(params, "workspaceId"),
          strategy: optStr(params, "strategy") as
            | "rebase"
            | "merge"
            | undefined,
          autoStash: optBool(params, "autoStash") ?? false,
          remote: optStr(params, "remote"),
        });
      case "git.rebase":
        return rebase({
          workspaceId: reqStr(params, "workspaceId"),
          ontoBranch: reqStr(params, "ontoBranch"),
          autoStash: optBool(params, "autoStash") ?? false,
        });
      case "git.githubHttps": {
        // Local only: deliberately absent from every remote allowlist.
        const choice = reqStr(params, "choice");
        if (choice !== "https" && choice !== "not-now") {
          throw new GitError({ code: "VALIDATION_FAILED", message: "choice must be https or not-now" });
        }
        answerGithubHttpsOffer(
          reqStr(params, "offerId"),
          choice,
          this.resolveReadCwd(reqStr(params, "workspaceId"), false),
        );
        return { ok: true };
      }
      case "git.fetch":
        return fetch({
          workspaceId: reqStr(params, "workspaceId"),
          prune: optBool(params, "prune") ?? false,
          remote: optStr(params, "remote"),
        });
      case "git.stashSave":
        return stashSave({
          workspaceId: reqStr(params, "workspaceId"),
          message: optStr(params, "message"),
        });
      case "git.stashPop":
        return stashPop({
          workspaceId: reqStr(params, "workspaceId"),
          stashRef: reqStr(params, "stashRef"),
        });
      case "git.checkoutBranch":
        await checkoutBranch({
          workspaceId: reqStr(params, "workspaceId"),
          branchName: reqStr(params, "branchName"),
          createIfMissing: optBool(params, "createIfMissing") ?? false,
        });
        return { ok: true };
      case "git.createBranch":
        await createBranchFrom({
          workspaceId: reqStr(params, "workspaceId"),
          sourceBranch: reqStr(params, "sourceBranch"),
          newBranchName: reqStr(params, "newBranchName"),
        });
        return { ok: true };
      case "git.renameBranch": {
        const workspaceId = reqStr(params, "workspaceId");
        const branch = await renameBranch({
          workspaceId,
          newName: reqStr(params, "newName"),
          expectedBranch: optStr(params, "expectedBranch"),
        });
        return { ok: true, branch };
      }
      case "git.changeTarget":
        return changeTargetBranch({
          workspaceId: reqStr(params, "workspaceId"),
          newTarget: reqStr(params, "newTarget"),
          rebase: optBool(params, "rebase") ?? false,
        });

      // ── Read: GitHub PR metadata ──────────────────────────
      // The engine GitHub fns resolve owner/repo from the workspaceId
      // themselves (workspaceRemote() → parseGitHubRemote on the workspace's
      // origin), exactly like the electron IPC handlers — so these ops just
      // pass { workspaceId, prNumber } through. PR metadata is NOT file
      // content, so there is NO secret filter (unlike git.status/diff/show).
      case "gh.authStatus":
        // No workspaceId: probes the host's token, never leaks repo paths.
        return getAuthStatus();
      case "gh.repoList":
        // Local only: the Mac's GitHub account. Absent from REMOTE_READABLE, so a remote client is refused.
        return listUserRepositories();
      case "gh.issueList":
      case "gh.issueGet": {
        // Local only, like gh.repoList: Create reads them before a workspace exists. Cloud and Remote ask Zeros.
        const { owner, repo } = parseGitHubRemote(reqStr(params, "originUrl"));
        if (op === "gh.issueList") return listIssues({ owner, repo, search: GithubIssueSearchSchema.optional().parse(params.search) });
        return getIssue({ owner, repo, number: GithubIssueNumberSchema.parse(params.number) });
      }
      case "gh.repoOwnerAvatar": {
        // Automatic repository-icon fallback. Resolve the origin from the
        // already-open checkout instead of trusting an arbitrary owner/repo
        // supplied by a bridge client. Public repositories work without GitHub
        // auth; a persisted credential also covers private repositories.
        const repoRoot = reqStr(params, "repoRoot");
        if (!isKnownRepoRoot(repoRoot)) {
          throw new GitError({
            code: "WORKSPACE_NOT_FOUND",
            message: "That repository isn't open in Zeros.",
          });
        }
        try {
          const originUrl = await readOriginUrl(repoRoot);
          return await getRepositoryOwnerAvatar(originUrl);
        } catch {
          // This is a visual fallback, never a blocking GitHub operation. No
          // origin, a non-GitHub host, missing access, rate limiting, and an
          // offline network all degrade to the repository initial.
          return null;
        }
      }
      // Publish-to-GitHub (create private repo + push). Desktop-only: these ops
      // are in NONE of the remote allowlists (isRemoteAllowed), so a remote
      // client is refused before reaching here — they write the user's GitHub +
      // host fs and are driven by the desktop publish dialog.
      case "gh.listOwners":
        return listGithubOwners();
      case "gh.checkRepoName":
        return checkRepoNameAvailable({
          owner: reqStr(params, "owner"),
          name: reqStr(params, "name"),
        });
      case "gh.publishRepo": {
        // Defense-in-depth: even a LOCAL bridge caller (these ops are
        // desktop-only — refused over the remote) may only publish a repo the
        // owner already opened, never an arbitrary host path. publishRepoToGithub
        // mutates the user's GitHub and runs git in repoRoot.
        const repoRoot = reqStr(params, "repoRoot");
        if (!isKnownRepoRoot(repoRoot)) {
          throw new GitError({
            code: "WORKSPACE_NOT_FOUND",
            message:
              "That repository isn't open in Zeros — open the folder first, then publish it.",
          });
        }
        return publishRepoToGithub({
          repoRoot,
          name: reqStr(params, "name"),
          owner: optStr(params, "owner"),
          private: optBool(params, "private") ?? true,
        });
      }
      // Local-only "Initialize Git": git init + initial commit, NO remote.
      // Desktop-only like the publish ops above — absent from every remote
      // allowlist, so a remote client is refused before it reaches here.
      case "git.initInPlace": {
        // Same isKnownRepoRoot clamp as gh.publishRepo: never init git in an
        // arbitrary host path supplied by a local bridge caller.
        const repoRoot = reqStr(params, "repoRoot");
        if (!isKnownRepoRoot(repoRoot)) {
          throw new GitError({
            code: "WORKSPACE_NOT_FOUND",
            message:
              "That folder isn't open in Zeros — open it first, then initialize Git.",
          });
        }
        return initRepoInPlace(repoRoot);
      }
      // Can the selected connection open a PR on this workspace's remote? A
      // read of the admitted workspace's configured remote. Cloud and Local
      // use the same Create PR control and status contract.
      case "gh.repoAccess": {
        const workspaceId = reqStr(params, "workspaceId");
        if (remote) this.resolveCwd(workspaceId);
        // Cloud's ambient installation credential is read-only. It cannot
        // answer for the human; the actual write obtains their exact grant.
        return getWorkspaceRepoAccess(workspaceId);
      }
      case "gh.prGet": {
        const workspaceId = reqStr(params, "workspaceId");
        const repository =
          await githubForgeAdapter.resolveRepository(workspaceId);
        return changeRequestToLegacyPr(
          await githubForgeAdapter.get({
            workspaceId,
            repository,
            number: reqNum(params, "prNumber"),
          }),
        );
      }
      case "gh.prChecks":
        return getPrChecks({
          workspaceId: reqStr(params, "workspaceId"),
          prNumber: reqNum(params, "prNumber"),
        });
      case "gh.prCheckAnnotations": {
        const checkRunId = reqNum(params, "checkRunId");
        if (!Number.isSafeInteger(checkRunId) || checkRunId <= 0)
          throw new GitError({ code: "VALIDATION_FAILED", message: "gh.prCheckAnnotations requires a check run ID" });
        return getCheckRunAnnotations({ workspaceId: reqStr(params, "workspaceId"), checkRunId });
      }
      case "gh.prCheckLog": {
        const checkRunId = reqNum(params, "checkRunId");
        if (!Number.isSafeInteger(checkRunId) || checkRunId <= 0)
          throw new GitError({ code: "VALIDATION_FAILED", message: "gh.prCheckLog requires a check run ID" });
        return getCheckRunLog({ workspaceId: reqStr(params, "workspaceId"), checkRunId });
      }
      case "gh.prRerunFailed": {
        const headSha = reqStr(params, "headSha");
        if (!/^[a-f0-9]{40}$/.test(headSha))
          throw new GitError({ code: "VALIDATION_FAILED", message: "gh.prRerunFailed requires the head commit it re-runs" });
        return rerunFailedPrChecks({
          workspaceId: reqStr(params, "workspaceId"),
          prNumber: reqNum(params, "prNumber"),
          headSha,
        });
      }
      case "gh.prCommits":
        return getPrCommits({
          workspaceId: reqStr(params, "workspaceId"),
          prNumber: reqNum(params, "prNumber"),
        });
      case "gh.prReviews":
        return getPrReviews({
          workspaceId: reqStr(params, "workspaceId"),
          prNumber: reqNum(params, "prNumber"),
        });
      case "gh.prInlineReview":
        return getPrInlineReview({
          workspaceId: reqStr(params, "workspaceId"),
          prNumber: reqNum(params, "prNumber"),
        });
      case "gh.prReviewDiff":
        return getPrReviewDiff({
          workspaceId: reqStr(params, "workspaceId"),
          prNumber: reqNum(params, "prNumber"),
        });

      // ── Write: GitHub PR mutations (restriction-gated for remote clients (trusted device; no per-op prompt)) ──
      case "gh.prCreate": {
        const workspaceId = reqStr(params, "workspaceId");
        const { repository, gitRemote } =
          await githubForgeAdapter.resolvePublicationTarget(workspaceId);
        // Raw branch publication is a Git transport operation, separate from
        // the hosted-review adapter. Preserve today's one-click behavior.
        await push({ workspaceId, setUpstream: true, remote: gitRemote });
        return changeRequestToLegacyPr(
          await githubForgeAdapter.create({
            workspaceId,
            repository,
            title: reqStr(params, "title"),
            body: reqStr(params, "body"),
            draft: optBool(params, "draft") ?? true,
          }),
        );
      }
      case "gh.prUpdate": {
        const workspaceId = reqStr(params, "workspaceId");
        const repository =
          await githubForgeAdapter.resolveRepository(workspaceId);
        return changeRequestToLegacyPr(
          await githubForgeAdapter.update({
            workspaceId,
            repository,
            number: reqNum(params, "prNumber"),
            title: optStr(params, "title"),
            body: optStr(params, "body"),
          }),
        );
      }
      case "gh.prMarkReady": {
        const workspaceId = reqStr(params, "workspaceId");
        const repository =
          await githubForgeAdapter.resolveRepository(workspaceId);
        return changeRequestToLegacyPr(
          await githubForgeAdapter.markReady({
            workspaceId,
            repository,
            number: reqNum(params, "prNumber"),
          }),
        );
      }
      case "gh.prMerge": {
        const method = reqStr(params, "method");
        if (method !== "squash" && method !== "merge" && method !== "rebase") {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: `gh.prMerge: 'method' must be 'squash', 'merge', or 'rebase', got "${method}"`,
          });
        }
        const expectedHeadSha = optStr(params, "expectedHeadSha");
        if (expectedHeadSha !== undefined && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(expectedHeadSha)) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: "gh.prMerge: 'expectedHeadSha' must be a full commit ID",
          });
        }
        const workspaceId = reqStr(params, "workspaceId");
        const repository =
          await githubForgeAdapter.resolveRepository(workspaceId);
        const result = await githubForgeAdapter.merge({
          workspaceId,
          repository,
          number: reqNum(params, "prNumber"),
          method,
          ...(expectedHeadSha !== undefined ? { expectedHeadSha } : {}),
          commitTitle: optStr(params, "commitTitle"),
          commitMessage: optStr(params, "commitMessage"),
          ...(optBool(params, "deleteBranch") === true ? { deleteBranch: true } : {}),
        });
        return {
          sha: result.resultGitObject.hex,
          ...(result.branchDeletion ? { branchDeletion: result.branchDeletion } : {}),
        };
      }
      case "gh.prAutoMerge": {
        const method = optStr(params, "method");
        if (method !== undefined && method !== "squash" && method !== "merge" && method !== "rebase") {
          throw new GitError({ code: "VALIDATION_FAILED", message: "gh.prAutoMerge: 'method' must be 'squash', 'merge', or 'rebase'" });
        }
        const expectedHeadSha = optStr(params, "expectedHeadSha");
        if (expectedHeadSha !== undefined && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(expectedHeadSha)) {
          throw new GitError({ code: "VALIDATION_FAILED", message: "gh.prAutoMerge: 'expectedHeadSha' must be a full commit ID" });
        }
        return setPrAutoMerge({
          workspaceId: reqStr(params, "workspaceId"),
          prNumber: reqNum(params, "prNumber"),
          enable: optBool(params, "enable") === true,
          ...(method !== undefined ? { method } : {}),
          ...(expectedHeadSha !== undefined ? { expectedHeadSha } : {}),
        });
      }
      case "gh.prComment": {
        if (params.kind === "line") {
          return postPrLineComment(prLineCommentSchema.parse(params));
        }
        if (params.kind === "reply") {
          return replyPrReviewThread(prThreadReplySchema.parse(params));
        }
        if (params.kind === "resolve") {
          await setPrReviewThreadResolved(prThreadResolveSchema.parse(params));
          return { ok: true };
        }
        if (params.kind === "approve") {
          return approvePr(prApproveSchema.parse(params));
        }
        if (params.kind !== undefined) {
          throw new GitError({ code: "VALIDATION_FAILED", message: "Unknown review comment action." });
        }
        const workspaceId = reqStr(params, "workspaceId");
        const repository =
          await githubForgeAdapter.resolveRepository(workspaceId);
        const result = await githubForgeAdapter.comment({
          workspaceId,
          repository,
          number: reqNum(params, "prNumber"),
          body: reqStr(params, "body"),
        });
        return { id: Number(result.providerCommentId), url: result.url };
      }
      case "gh.prSync":
        // Detect + backfill the workspace's PR from GitHub. Returns the PR (or
        // null) and stamps the row when a not-yet-recorded PR is found.
        return syncWorkspacePr(reqStr(params, "workspaceId"));
      case "gh.prObserved":
        if (remote || !opts.pullRequestReadings)
          throw new GitError({ code: "REMOTE_RESTRICTED", message: "Pull request readings stay on their own computer." });
        return opts.pullRequestReadings().filter((reading) =>
          !Array.isArray(params.workspaceIds) || params.workspaceIds.includes(reading.workspaceId));
      case "gh.prOrganizations":
        if (remote || !opts.setPullRequestOrganizations)
          throw new GitError({ code: "REMOTE_RESTRICTED", message: "Pull request readings stay on their own computer." });
        opts.setPullRequestOrganizations(strArr(params, "organizationIds"));
        return null;

      case "gh.autoFix":
      case "gh.setAutoFix":
      case "gh.autoFixAgain":
        if (remote || !opts.autoFix) throw new GitError({ code: "REMOTE_RESTRICTED", message: "Auto-fix stays on its own computer." });
        if (op === "gh.setAutoFix")
          await opts.autoFix.set({ workspaceId: reqStr(params, "workspaceId"), prNumber: Number(params.prNumber), chatId: optStr(params, "chatId") ?? null, on: params.on === true });
        if (op === "gh.autoFixAgain") opts.autoFix.again(reqStr(params, "chatId"));
        return opts.autoFix.list();

      // ── The remaining database-touching operations moved off
      //    in-process Electron IPC onto the bridge. Their DB-touching handlers
      //    were removed from apps/desktop/electron/ipc/commands/git.ts (the file remains, now
      //    DB-free). These are NOT in the remote allowlists, so a remote client is
      //    refused by deny-by-default (the gate runs before dispatch); only the
      //    LOCAL desktop reaches them. ──
      // Write: git — extended
      case "git.reset": {
        const workspaceId = reqStr(params, "workspaceId");
        const mode = reqStr(params, "mode") as ResetMode;
        const confirm = optBool(params, "confirm");
        if (mode === "hard" && confirm === true) {
          const current = await status(workspaceId);
          const changedPaths = new Set(current.untracked);
          for (const change of [
            ...current.staged,
            ...current.unstaged,
            ...current.conflicted,
          ]) {
            changedPaths.add(change.path);
            if (change.oldPath) changedPaths.add(change.oldPath);
          }
          const unsavedDesign = await designPathsInCodeMutation(
            workspaceId,
            [...changedPaths],
            this.resolveReadCwd(workspaceId, remote),
          );
          if (unsavedDesign.length > 0) {
            throw new GitError({
              code: "VALIDATION_FAILED",
              message: `Resetting would discard ${unsavedDesign.length} unsaved design ${unsavedDesign.length === 1 ? "path" : "paths"} (e.g. ${unsavedDesign[0]}).`,
              remediation:
                "Stage and commit the current Design document before resetting the checkout.",
              context: { workspaceId },
            });
          }
        }
        await reset({
          workspaceId,
          mode,
          ref: optStr(params, "ref"),
          confirm,
        });
        return { ok: true };
      }
      case "git.restore": {
        const workspaceId = reqStr(params, "workspaceId");
        const paths = strArr(params, "paths");
        assertLiteralGitMutationPaths(paths, "Restoring");
        this.resolveReadCwd(workspaceId, remote);
        if (remote) await assertNoDesignPathWrites(
          workspaceId,
          paths,
          "restoring",
          this.resolveReadCwd(workspaceId, remote),
        );
        await restoreFrom({
          workspaceId,
          paths,
          source: reqStr(params, "source"),
          staged: optBool(params, "staged"),
        });
        return { ok: true };
      }
      case "git.clean": {
        const workspaceId = reqStr(params, "workspaceId");
        const paths = optStrArr(params, "paths");
        if (paths && paths.length > 0) {
          assertLiteralGitMutationPaths(paths, "Cleaning");
          await assertNoDesignPathWrites(
            workspaceId,
            paths,
            "cleaning",
            this.resolveReadCwd(workspaceId, remote),
          );
        } else {
          // A pathless clean sweeps every untracked file — including
          // not-yet-saved frames (untracked ON PURPOSE, so the engine can
          // write them without an unfence). Refuse while any exist rather
          // than silently destroying unsaved design work. Rowless/local-main
          // roots use the same semantic check as managed worktrees.
          const cwd = this.resolveReadCwd(workspaceId, remote);
          const untrackedDesign = await designPathsInCodeMutation(
            workspaceId,
            (await status(workspaceId)).untracked,
            cwd,
          );
          if (untrackedDesign.length > 0) {
            throw new GitError({
              code: "VALIDATION_FAILED",
              message: `Cleaning would delete ${untrackedDesign.length} unsaved design ${untrackedDesign.length === 1 ? "file" : "files"} (e.g. ${untrackedDesign[0]}).`,
              remediation:
                "Stage and commit the Design draft first, or clean only specific paths outside the Design directory.",
              context: { workspaceId },
            });
          }
        }
        return clean({
          workspaceId,
          paths,
          directories: optBool(params, "directories"),
          confirm: optBool(params, "confirm") ?? false,
        });
      }
      case "git.merge":
        return merge({
          workspaceId: reqStr(params, "workspaceId"),
          branch: reqStr(params, "branch"),
          noFF: optBool(params, "noFF"),
        });
      case "git.cherryPick":
        return cherryPick({
          workspaceId: reqStr(params, "workspaceId"),
          sha: reqStr(params, "sha"),
        });
      case "git.revert":
        return revert({
          workspaceId: reqStr(params, "workspaceId"),
          sha: reqStr(params, "sha"),
        });
      case "git.continue":
        return continueOperation(reqStr(params, "workspaceId"));
      case "git.abort":
        return abortOperation(reqStr(params, "workspaceId"));
      case "git.stashApply":
        return applyStash({
          workspaceId: reqStr(params, "workspaceId"),
          stashRef: reqStr(params, "stashRef"),
        });
      case "git.stashDrop":
        await dropStash({
          workspaceId: reqStr(params, "workspaceId"),
          stashRef: reqStr(params, "stashRef"),
        });
        return { ok: true };
      case "git.deleteBranch":
        await deleteBranch({
          workspaceId: reqStr(params, "workspaceId"),
          branchName: reqStr(params, "branchName"),
          force: optBool(params, "force"),
        });
        return { ok: true };
      case "git.stageHunk": {
        const workspaceId = reqStr(params, "workspaceId");
        const patch = reqStr(params, "patch");
        const patchPaths = await this.inspectGitApplyPatchPaths(
          workspaceId,
          patch,
        );
        this.resolveReadCwd(workspaceId, remote);
        if (remote) await assertNoDesignPathWrites(
          workspaceId,
          patchPaths,
          "staging",
          this.resolveReadCwd(workspaceId, remote),
        );
        await stageHunk({ workspaceId, patch });
        return { ok: true };
      }
      case "git.unstageHunk": {
        const workspaceId = reqStr(params, "workspaceId");
        const patch = reqStr(params, "patch");
        const patchPaths = await this.inspectGitApplyPatchPaths(
          workspaceId,
          patch,
        );
        this.resolveReadCwd(workspaceId, remote);
        if (remote) await assertNoDesignPathWrites(
          workspaceId,
          patchPaths,
          "unstaging",
          this.resolveReadCwd(workspaceId, remote),
        );
        await unstageHunk({
          workspaceId,
          patch,
        });
        return { ok: true };
      }
      case "git.discardHunk": {
        const workspaceId = reqStr(params, "workspaceId");
        const patch = reqStr(params, "patch");
        const patchPaths = await this.inspectGitApplyPatchPaths(
          workspaceId,
          patch,
        );
        this.resolveReadCwd(workspaceId, remote);
        if (remote) await assertNoDesignPathWrites(
          workspaceId,
          patchPaths,
          "discarding",
          this.resolveReadCwd(workspaceId, remote),
        );
        await discardHunk({ workspaceId, patch });
        return { ok: true };
      }
      case "git.tagCreate":
        await createTag({
          workspaceId: reqStr(params, "workspaceId"),
          name: reqStr(params, "name"),
          ref: optStr(params, "ref"),
          message: optStr(params, "message"),
        });
        return { ok: true };
      case "git.tagDelete":
        await deleteTag({
          workspaceId: reqStr(params, "workspaceId"),
          name: reqStr(params, "name"),
        });
        return { ok: true };
      // Read: git — extended (raw result, matching the old IPC return shape)
      case "git.stashList":
        return listStashes(reqStr(params, "workspaceId"));
      case "git.tagList":
        return listTags(reqStr(params, "workspaceId"));
      case "git.listAllBranches":
        return listAllBranches({
          repoSlug: reqStr(params, "repoSlug"),
          repoRoot: reqStr(params, "repoRoot"),
        });
      // Workspace lifecycle
      case "workspace.setStatus": {
        const workspaceId = reqStr(params, "workspaceId");
        const status = reqStr(params, "status");
        const valid: readonly WorkspaceStatus[] = [
          "backlog",
          "in-progress",
          "in-review",
          "done",
          "cancelled",
        ];
        if (!valid.includes(status as WorkspaceStatus)) {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: `Invalid workspace status "${status}"`,
          });
        }
        setWorkspaceStatus(workspaceId, status as WorkspaceStatus);
        return { ok: true };
      }
      // ── Mode switch: one workspace, two modes ─────────────
      // Desktop-local or an admitted cloud manager. The trusted-device relay
      // remains denied: first entry can initialize workspace-owned files.
      // The lifecycle prologue already refused archived rows, active
      // lifecycle flights, and missing checkouts (setMode is in
      // LIFECYCLE_GATED_WORKSPACE_OPS).
      case "workspace.setMode": {
        // Deny-by-default already refuses relay clients before dispatch; keep
        // the defence-in-depth check anyway (same posture as prepareCreate).
        if (remote) {
          throw new GitError({
            code: "REMOTE_RESTRICTED",
            message: "Workspace modes can be switched only in the desktop app.",
          });
        }
        const workspaceId = reqStr(params, "workspaceId");
        const requested = reqStr(params, "mode");
        if (requested !== "code" && requested !== "design") {
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: `Invalid workspace mode "${requested}"`,
          });
        }
        const mode = requested as WorkspaceMode;
        const workspace = getWorkspaceById(workspaceId);
        if (!workspace) {
          throw new GitError({
            code: "WORKSPACE_NOT_FOUND",
            message: `Workspace ${workspaceId} not found`,
          });
        }
        const current: WorkspaceMode =
          workspace.kind === "design" ? "design" : "code";
        if (current === mode) return { ok: true, mode };
        if (mode === "design") {
          const snapshot = await enterDesignMode(workspace, () =>
            this.readDesignSnapshot(workspace, remote, {
              hostLocalResources,
            }),
          );
          // Hand the renderer the aggregate generated by this same lifecycle
          // turn. Without this receipt, it confirms the mode, mounts Design,
          // and immediately pays a second full parse/lint request before the
          // first frame can paint.
          return {
            ok: true,
            mode,
            snapshot,
          };
        } else await exitDesignMode(workspace);
        return { ok: true, mode };
      }
      case "workspace.archive": {
        const workspaceId = reqStr(params, "workspaceId");
        const merged = params.mergedPullRequest as { number?: unknown; head?: unknown; branch?: unknown } | undefined;
        if (merged !== undefined && (!merged || typeof merged.number !== "number" || typeof merged.head !== "string" || !/^[0-9a-f]{40,64}$/.test(merged.head))) {
          throw new GitError({ code: "VALIDATION_FAILED", message: "A merged pull request must identify its number and head." });
        }
        const result = await archiveWorkspace(
          {
            workspaceId,
            stashUncommitted: optBool(params, "stashUncommitted") ?? false,
            archiveInUse: this.workspaceArchiveInUse,
            ...archiveAnswers(params),
            ...(merged ? { mergedPullRequest: { number: merged.number as number, head: merged.head as string,
              ...(typeof merged.branch === "string" ? { branch: merged.branch } : {}) } } : {}),
          },
          async (mode) => {
            // This callback runs INSIDE the engine lifecycle single-flight, so a
            // timeout probe sees archive active even while process shutdown is
            // still waiting. Reap only after exact Git ownership is proved: a
            // stale row must never kill work in a replacement folder.
            const target = getWorkspaceById(workspaceId);
            if (target && (await workspaceOwnsManagedCheckout(workspaceId))) {
              await this.workspaceProcessReaper?.(workspaceId, target.path, mode);
            }
          },
          this.workspaceCheckoutWatchSuspender ?? undefined,
          this.repoTaskBoundaryFactory ?? undefined,
        );
        forgetWorkspaceDesignApi(result.workspace.path);
        this.forgetDesignHistory(result.workspace.path);
        forgetDesignDirectoryName(result.workspace.path);
        forgetDesignSelection(workspaceId);
        forgetDesignScreenshots(workspaceId);
        return result;
      }
      // "Continue" after a merged PR — same worktree + chats, fresh generated
      // branch, PR fields cleared. The cloud actor policy admits this as an
      // edit. It remains absent from the legacy trusted-device allowlist.
      case "workspace.continueOnNewBranch":
        return continueOnNewBranch({
          workspaceId: reqStr(params, "workspaceId"),
          baseBranch: optStr(params, "baseBranch"),
          mergedSha: optStr(params, "mergedSha"),
        });
      case "workspace.restore":
      case "workspace.recover": {
        const workspaceId = reqStr(params, "workspaceId"), since = Date.now();
        const restored = await (op === "workspace.restore" ? restoreWorkspace : recoverMissingWorkspace)(workspaceId);
        fetchLfsFiles(restored.path, { since });
        if (!restored.setupRestoreId) return restored;
        const { setupRestoreId, ...plain } = restored;
        const ws = restored.workspace;
        if (!ws) return plain;
        try {
          const command = await resolveRepositorySetupCommand({
            repoRoot: ws.repoRoot, inlineCommand: resolveRepoScript(ws.path, "setup") || undefined, allowAutoSetup: true,
          });
          return command && getWorkspaceMeta(workspaceId, SETUP_RESTORE_KEY) === setupRestoreId ? restored : plain;
        } catch {
          // An unreadable setting cannot undo a committed restore.
          return plain;
        }
      }
      case "workspace.recoveryInfo":
        return getWorkspaceRecoveryInfo(reqStr(params, "workspaceId"));
      case "workspace.reconnectRepository": {
        if (remote) throw new GitError({ code: "REMOTE_RESTRICTED", message: "Local only." });
        const reconnected = await reconnectRepository(
          reqStr(params, "workspaceId"), reqStr(params, "path"), id => this.agentsAtWork?.(id) ?? false,
          (rows, repair) => this.withDesignTerritoryTransition(rows.map(ws => ({
            workspaceId: ws.id,
            designDirectory: nodePath.join(ws.path, ...designDirectoryNameFor(ws.path).split("/")),
          })), repair),
        );
        // File copies of deleted chats that could not be found until now.
        if (reconnected.status === "repaired") void this.chatErasures.start();
        return reconnected;
      }
      case "workspace.locate":
        return locateWorkspaceFolder(
          reqStr(params, "workspaceId"),
          reqStr(params, "path"),
        );
      case "workspace.deleteSnapshot": {
        const archivedAt = params.archivedAt;
        if (
          typeof archivedAt !== "number" ||
          !Number.isFinite(archivedAt) ||
          archivedAt < 0
        )
          throw new GitError({
            code: "VALIDATION_FAILED",
            message: "An exact archive date is required.",
          });
        return deleteWorkspaceSnapshot({
          workspaceId: reqStr(params, "workspaceId"),
          archiveSnapshot: reqStr(params, "archiveSnapshot"),
          archivedAt,
        });
      }
      case "workspace.deleteFromRepository":
      case "workspace.deleteMissing":
      case "workspace.delete": {
        const workspaceId = reqStr(params, "workspaceId");
        const missingOnly = op === "workspace.deleteMissing";
        const fromRepository = op === "workspace.deleteFromRepository";
        const workspacePath = getWorkspaceById(workspaceId)?.path;
        // From a paired device the chats stay, as they do for the owner of another computer.
        const eraseChats = remote ? undefined : { keep: optStrArr(params, "keepChats") ?? [] };
        let chats = 0;
        await deleteWorkspace(
          {
            workspaceId,
            eraseChats,
            includeBranch: !fromRepository && !missingOnly && (optBool(params, "includeBranch") ?? false),
            missingOnly,
            expectedRepoRoot: fromRepository ? reqStr(params, "expectedRepoRoot") : undefined,
            registeredRoot: fromRepository ? optStr(params, "registeredRoot") : undefined,
            expectedUncommitted: params.expectedUncommitted === null ? null : optNum(params, "expectedUncommitted"),
          },
          async () => {
            // Same single-flight + ownership rule as archive.
            const target = getWorkspaceById(workspaceId);
            if (target && (await workspaceOwnsManagedCheckout(workspaceId))) {
              await this.workspaceProcessReaper?.(workspaceId, target.path, "stop-processes");
            }
            if (!target || !eraseChats) return;
            // The reaper leaves out adopted and missing folders. New agents are held back by the lifecycle itself.
            chats = await this.withSelectedChatsStopped(() => workspaceChats(target, eraseChats.keep), opts.withConversationMutation, (current) => current.length);
          },
          this.workspaceCheckoutWatchSuspender ?? undefined,
        );
        void this.chatErasures.start();
        if (workspacePath) {
          forgetWorkspaceDesignApi(workspacePath);
          this.forgetDesignHistory(workspacePath);
          forgetDesignDirectoryName(workspacePath);
        }
        forgetDesignSelection(workspaceId);
        forgetDesignScreenshots(workspaceId);
        return { ok: true, chats };
      }
      case "workspace.createFromBranch": {
        const result = await createWorkspaceFromBranch({
          repoRoot: reqStr(params, "repoRoot"),
          repoSlug: optStr(params, "repoSlug"),
          organizationId: optStr(params, "organizationId"),
          branchName: reqStr(params, "branchName"),
          sourceTool: optStr(params, "sourceTool") as DetectedTool | undefined,
          prNumber: optNum(params, "prNumber"),
          prUrl: optStr(params, "prUrl"),
          // These are engine-resolved, repo-scoped seed paths (not arbitrary
          // caller paths), so cloud creation keeps local workspace parity.
          seedFiles: true,
        });
        // Branch/PR workspaces need the same dependency setup as an ordinary
        // newly created workspace. Resolution is quick; the setup PTY itself
        // is background and runs through repo-code-task containment for local or cloud.
        {
          // A bounded create-time seed scan may still be completing. Do not let
          // setup read a half-copied .env/.npmrc, and do not hold the create RPC
          // open while that uncommon cold-disk pass finishes.
          const settled = this.holdSetup(result.workspaceId, { command: null });
          void whenSeedingSettled(result.workspaceId)
            .then(() => this.submoduleFetcher?.(result.workspaceId))
            .then(async () => {
              const ws = getWorkspaceById(result.workspaceId);
              if (ws && ws.archivedAt == null && !this.wasRestoredSinceCreation(ws.id)) {
                await this.triggerWorkspaceSetup(ws, { onCreate: true });
              }
            })
            .catch((err) => {
              console.warn(
                `[create-from-branch] background setup failed to start for ${result.workspaceId}: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }).finally(settled);
        }
        return result;
      }
      case "workspace.adoptExisting": {
        const adopted = await adoptExistingWorktree({
          repoRoot: reqStr(params, "repoRoot"),
          worktreePath: reqStr(params, "worktreePath"),
          branchName: reqStr(params, "branchName"),
          repoSlug: optStr(params, "repoSlug"),
          organizationId: optStr(params, "organizationId"),
          sourceTool: optStr(params, "sourceTool") as DetectedTool | undefined,
        });
        return adopted;
      }
      case "workspace.proposeBranchName":
        return proposeBranchRename({
          workspaceId: reqStr(params, "workspaceId"),
          prompt: reqStr(params, "prompt"),
        });
      // GitHub: list PRs (DB-free, but routed here so ALL PR ops live on the
      // bridge; auth ops stay in Electron main). Remote discovery is bound to
      // the admitted checkout. Local create-from pickers keep their historical
      // originUrl/owner/repo contract before a workspace exists.
      case "gh.prList":
      case "gh.branchList": {
        let owner: string;
        let repo: string;
        const originUrl = optStr(params, "originUrl");
        const workspaceId = optStr(params, "workspaceId");
        if (remote || workspaceId) {
          const id = reqStr(params, "workspaceId");
          this.resolveCwd(id);
          const repository = await githubForgeAdapter.resolveRepository(id);
          owner = repository.owner;
          repo = repository.name;
        } else if (originUrl) {
          const parsed = parseGitHubRemote(originUrl);
          owner = parsed.owner;
          repo = parsed.repo;
        } else {
          owner = reqStr(params, "owner");
          repo = reqStr(params, "repo");
        }
        if (op === "gh.branchList") return listRepositoryBranches({ owner, repo });
        return listPrs({
          owner,
          repo,
          state: optStr(params, "state") as
            | "open"
            | "closed"
            | "all"
            | undefined,
        });
      }

      // ── Detach mode (Spotlight equivalent) ──
      // Mutates detach_state (zeros.db) + the root checkout, so it lives here on
      // the engine bridge with the other DB-touching ops. LOCAL-only (a host op;
      // absent from the remote allowlists). No renderer caller today — the UI was
      // never built — but it's wired so reviving detach needs only the UI.
      case "detach.start":
        return detachStart({ workspaceId: reqStr(params, "workspaceId") });
      case "detach.stop":
        return detachStop();
      case "detach.status":
        return detachStatus();

      // ── Turns (v13: footer / per-turn changes / reset) ──
      // A turn = one agent prompt() round-trip, recorded by the engine's turn
      // hooks (index.ts beginTurn/finishTurn). Reads power the footer pills, the
      // Changes-tab turn filter, and the per-turn diff; reset = transcript
      // truncation + per-path 3-way-merge restore (see git/turns-git.ts).
      case "turns.list":
        return {
          turns: await listHistoryTurns(reqStr(params, "workspaceId"), {
            limit: optNum(params, "limit"),
            offset: optNum(params, "offset"),
            before: optNum(params, "before"),
            after:
              params.after === undefined
                ? undefined
                : turnHistoryCursorSchema.parse(params.after),
          }),
        };
      case "turns.commits": {
        const shas = params.shas;
        if (!Array.isArray(shas) || shas.length > TURN_COMMIT_LOOKUP_LIMIT || !shas.every(isTurnCommitSha))
          throw new GitError({ code: "VALIDATION_FAILED", message: "turns.commits requires full commit SHAs" });
        return { commits: await listHistoryCommitLinks(reqStr(params, "workspaceId"), shas) };
      }
      case "turns.get": {
        const chatId = reqStr(params, "chatId");
        const turn = getTurn(chatId, reqStr(params, "turnId"));
        return turn && params.resetScope === true
          ? { turn, resetCount: resetCount(listTurnsForChat(chatId, { resettableOnly: true }), turn.ord) }
          : { turn };
      }
      case "turns.diff": {
        const turn = getTurn(
          reqStr(params, "chatId"),
          reqStr(params, "turnId"),
        );
        if (!turn || !turn.folder || !turn.preSnapshot || !turn.postSnapshot) {
          return { patch: "" };
        }
        const only = optStr(params, "path");
        const paths = turn.files.filter(file => !file.tooLarge && (!only || file.path === only)).map(file => file.path);
        return {
          patch: await turnPatch(
            turn.folder,
            turn.preSnapshot,
            turn.postSnapshot,
            paths,
          ),
        };
      }
      case "turns.reset": {
        const chatId = reqStr(params, "chatId");
        const turnId = reqStr(params, "turnId");
        const mode = (optStr(params, "mode") ?? "filesAndTranscript") as
          | "filesAndTranscript"
          | "filesOnly"
          | "transcriptOnly";
        const apply = async (retire: () => Promise<void>) => {
          const turn = getTurn(chatId, turnId);
          const editing = params.edit === true && mode !== "filesOnly";
          const replacement = editing && params.replacement ? params.replacement as Record<string, unknown> : undefined;
          const checkEdit = () => {
            if (!editing) return;
            const rows = getChatMessagesFrom(chatId, turnId)?.rows;
            const anchor = rows?.findIndex(row => row.msgId === params.lastMsgId) ?? -1;
            if (!rows || replacement && (anchor < 0 || rows.slice(anchor + 1).some(row =>
              row.kind === "text" && JSON.parse(row.payload).role === "user")))
              throw new GitError({ code: "VALIDATION_FAILED", message: "This conversation changed. Reload it before editing." });
          };
          checkEdit();
          const replacementId = replacement ? reqStr(replacement, "id") : editing ? crypto.randomUUID() : undefined;
          const saveReplacement = () => {
            if (!replacement || !replacementId) return;
            const createdAt = Date.now();
            upsertChatMessagesBulk(chatId, [{ msgId: replacementId, kind: "text", createdAt,
              payload: JSON.stringify({ id: replacementId, kind: "text", role: "user", text: replacement.text,
                attachments: replacement.attachments, segments: replacement.segments, createdAt }) }]);
          };
          if (!turn && editing) {
            await retire();
            const truncated = openZerosDb().transaction(() => {
              checkEdit();
              const rows = getChatMessagesFrom(chatId, turnId)?.rows ?? [];
              const first = rows.find(row => getTurn(chatId, row.msgId));
              if (first) deleteTurnsFrom(chatId, first.msgId);
              const count = truncateChatMessagesFrom(chatId, turnId);
              if (count) resetConversationContext(chatId);
              saveReplacement();
              return count;
            })();
            return { truncated, resetId: "", replacementId, applied: [], conflicts: [], skipped: [], resetPaths: [], preResetSnapshot: null };
          }
          if (!turn) {
            throw new GitError({
              code: "VALIDATION_FAILED",
              message: `unknown turn ${turnId}`,
            });
          }
          const willTruncate = mode !== "filesOnly";
          if (willTruncate) await retire();
          checkEdit();
          const folder = turn.folder ?? "";
          // Authored union across THIS chat's turns from this one onward (confirmed
          // reset scope: "this turn + all later turns of this chat").
          const chatTurns = listTurnsForChat(chatId, { resettableOnly: true });
          const span = resettableSpan(chatTurns.filter((t) => t.ord >= turn.ord));
          const authored = [
            ...new Set(span.flatMap((t) => t.files.map((f) => f.path))),
          ];
          // Capture the rows the truncate is about to delete, BEFORE deleting, so
          // undo can restore the full CONVERSATION (user messages, every tool call
          // with its inputs/outputs, the final answer) + turn rows — not just the
          // files. Skipped for filesOnly (no truncation happens).
          const captured = willTruncate
            ? getChatMessagesFrom(chatId, turnId)
            : null;
          const capturedTurns = willTruncate
            ? getRawTurnsFrom(chatId, turnId)
            : [];

          let fileResult: Awaited<ReturnType<typeof applyTurnSpanReset>> = {
            applied: [],
            conflicts: [],
            skipped: [],
            preResetSnapshot: null,
            postResetSnapshot: null,
          };
          if (mode !== "transcriptOnly" && folder) {
            // Unwind only file-changing turns, newest-first inside the helper.
            // Each path uses the pre/post pair of the turn that authored it, so a
            // later conversational turn or another-file edit cannot become a
            // false merge base and clobber concurrent work.
            fileResult = await applyTurnSpanReset(
              folder,
              chatId,
              span
                .filter((item) => item.files.length > 0)
                .map((item) => ({
                  paths: item.files.map((file) => file.path),
                  preSnapshot: item.preSnapshot,
                  postSnapshot: item.postSnapshot,
                })),
              skippedIdentities(span),
            );
          }
          // Stash everything undo needs under a fresh id, then cap per chat.
          const resetId = replacementId
            ? `edit:${(getConversationContext(chatId)?.generation ?? 0) + 1}:${replacementId}`
            : `reset-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          let truncated = 0;
          let turnIds: string[] = [];
          const commit = openZerosDb().transaction(() => {
            if (willTruncate) {
              checkEdit();
              truncated = truncateChatMessagesFrom(chatId, turnId);
              turnIds = deleteTurnsFrom(chatId, turnId).turnIds;
              saveReplacement();
              resetConversationContext(chatId);
            }
            saveResetUndo({
              resetId,
              chatId,
              folder: folder || null,
              snapshot: fileResult.preResetSnapshot,
              postSnapshot: fileResult.postResetSnapshot,
              resetPaths: fileResult.undoPaths ?? [],
              cutOrd: captured?.cutOrd ?? null,
              messages: captured?.rows ?? [],
              turns: capturedTurns,
              createdAt: Date.now(),
            });
            return pruneResetUndo(chatId, RESET_UNDO_KEEP);
          });
          let expiredTurns;
          try { expiredTurns = commit(); }
          catch (error) {
            if (editing && fileResult.preResetSnapshot) {
              const results = await undoTurnReset(folder, fileResult.preResetSnapshot, fileResult.undoPaths ?? [], fileResult.postResetSnapshot, skippedIdentities(span)).catch(() => null);
              if (!results || results.some(row => row.result === "conflict" || row.result === "skipped")) throw new Error("Couldn’t undo the reset");
            }
            throw error;
          }
          // Keep both checkpoints reachable while Undo can restore an observed turn.
          const retained = new Set(capturedTurns.filter(row => row.observation).map(row => row.turn_id));
          if (folder && turnIds.length) {
            await deleteSnapshotRefs(folder, chatId, turnIds.filter(id => !retained.has(id)));
          }
          for (const expired of expiredTurns) {
            if (expired.folder && !getTurn(chatId, expired.turn_id)) {
              await deleteSnapshotRefs(expired.folder, chatId, [expired.turn_id]);
            }
          }
          return {
            applied: fileResult.applied,
            conflicts: fileResult.conflicts,
            skipped: fileResult.skipped,
            preResetSnapshot: fileResult.preResetSnapshot,
            resetPaths: authored,
            truncated,
            resetId,
            ...(replacementId && { replacementId }),
          };
        };
        return mode !== "filesOnly" && opts.withConversationMutation
          ? opts.withConversationMutation(chatId, apply)
          : apply(async () => {});
      }
      case "turns.undoReset": {
        const resetId = reqStr(params, "resetId");
        const chatId = getResetUndo(resetId)?.chatId;
        // Undo carries a reset id, not a caller-supplied chat id. Resolve and
        // authorize its actual owner before touching either files or context.
        if (remote && chatId && this.remoteChatRestricted(chatId)) {
          throw new GitError({ code: "REMOTE_RESTRICTED", message: "This chat is in a workspace restricted from remote access." });
        }
        const apply = async (retire: () => Promise<void>) => {
          const rec = getResetUndo(resetId);
          if (!rec) {
            return {
              restored: [],
              transcriptRestored: false,
              messagesRestored: 0,
            };
          }
          // Only the replacement issued for this cut may occupy the old prompt's slot.
          // Check before stopping a live session, then again after late events drain.
          const [, generation, replacementId] = /^edit:(\d+):(.+)$/.exec(resetId) ?? [];
          const pending = () => {
            if (rec.cutOrd == null || getConversationContext(rec.chatId)?.generation !== Number(generation)) return false;
            const tail = listChatMessagesAfterOrd(rec.chatId, rec.cutOrd - 1, 3);
            return !tail.length || tail[0].msgId === replacementId && (tail.length === 1 ||
              tail.length === 2 && tail[1].kind === "error_notice" && JSON.parse(tail[1].payload).turnFailure?.turnId === replacementId);
          };
          const refused = { restored: [], transcriptRestored: false, messagesRestored: 0 };
          if (replacementId) {
            if (!pending()) return refused;
            await retire();
            if (!pending()) return refused;
          }
          // 1) Files — restore the working tree from the pre-reset snapshot.
          // rec.postSnapshot (the tree the reset left) is the 3-way merge base:
          // edits made AFTER the reset are merged around, overlaps conflict and
          // stay put. Legacy records (null) keep the original blind restore.
          const restored =
            rec.snapshot && rec.folder
              ? await undoTurnReset(
                  rec.folder,
                  rec.snapshot,
                  rec.resetPaths,
                  rec.postSnapshot,
                  skippedIdentities(rec.turns.length ? rec.turns.map(row => toTurnRow(row, true))
                    : listTurnsForChat(rec.chatId, { resettableOnly: true })),
                )
              : [];
          // 2) Transcript — re-insert the stashed messages + turns ONLY when the
          // chat wasn't continued past the reset (the truncated ord range is still
          // free), so they land at their exact original positions. Otherwise the
          // files are undone but the conversation is left as-is (the caller warns).
          let transcriptRestored = false;
          let messagesRestored = 0;
          if (
            rec.cutOrd != null &&
            rec.messages.length > 0 &&
            (replacementId ? pending() : maxChatMessageOrd(rec.chatId) < rec.cutOrd)
          ) {
            if (!replacementId) await retire();
            openZerosDb().transaction(() => {
              if (replacementId) {
                truncateChatMessagesFrom(rec.chatId, replacementId);
                deleteTurnsFrom(rec.chatId, replacementId);
              }
              reinsertChatMessages(rec.chatId, rec.messages);
              reinsertTurns(rec.turns);
              resetConversationContext(rec.chatId);
            })();
            transcriptRestored = true;
            messagesRestored = rec.messages.length;
          }
          deleteResetUndo(resetId);
          if (!transcriptRestored) {
            for (const turn of rec.turns) {
              if (turn.observation && turn.folder && !getTurn(rec.chatId, turn.turn_id)) {
                await deleteSnapshotRefs(turn.folder, rec.chatId, [turn.turn_id]);
              }
            }
          }
          // `chatId` lets the engine target the cross-device transcript re-window
          // nudge (params here carry only resetId); the renderer ignores it.
          return {
            restored,
            transcriptRestored,
            messagesRestored,
            ...(replacementId && { undoneEditId: replacementId }),
            chatId: rec.chatId,
          };
        };
        return chatId && opts.withConversationMutation
          ? opts.withConversationMutation(chatId, apply)
          : apply(async () => {});
      }

      default:
        throw new GitError({
          code: "VALIDATION_FAILED",
          message: `unknown workspace op: ${op}`,
        });
    }
  }
}
