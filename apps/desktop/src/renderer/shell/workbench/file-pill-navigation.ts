import { getActiveBridge } from "@/renderer/platform/bridge/active-bridge";
import { hasPendingFilePreview } from "@/renderer/platform/pending-file-preview";
import { WorkspaceRuntimeClient } from "@/renderer/platform/bridge/workspace-runtime-client";
import {
  cloudWorkspaceKey,
  parseCloudWorkspaceKey,
} from "@/renderer/platform/bridge/cloud-workspace-key";
import { relativeWorkspaceFilePath } from "@/renderer/platform/workspace-file-path";
import { useWorkspaceStore } from "@/renderer/state/store";
import { selectCurrentRepository, workbenchScopeForFolder } from "@/renderer/state/workspace-store";
import { inWorkspaceFolder, repositoryFile } from "@/renderer/state/workspace-repositories";
import type { Workspace, WorkspaceRepository } from "@/renderer/platform/git";
import { peekLiveWorkspaceUnion } from "@/renderer/state/use-projects";
import { findWorkspaceForFolder } from "@/renderer/state/workspace-resolution";
import { isLocalMainWorkspace } from "@/renderer/state/local-main-workspace";
import {
  prefetchWorkspaceFileRead,
  prefetchWorkspaceFileDiff,
} from "../workspace-file-data-cache";
import { buildDirectFileOpenAction } from "./direct-file-open";
import {
  createChangesTab,
  defaultScopeFor,
  type WorkbenchTab,
} from "./tab-model";
import { setChangesScope } from "./tabs/changes-filter-store";
import {
  changesSnapshotKey,
  readChangesSections,
} from "./tabs/changes-snapshot-cache";
import { isWorkbenchEditorDirty } from "./tabs/code-editor/editor-state";
import { findRequestedChange } from "./tabs/changes-selection";
import type { Action } from "@/renderer/state/workspace-store";

let changesRequestNonce = 0;
/** One number per external "open this file in Changes" request. */
export function nextChangesRequestNonce(): number {
  return ++changesRequestNonce;
}

export type FilePillDestination = "file" | "changes";

export function filePillPath(
  cwd: string | null | undefined,
  path: string,
): string | null {
  if (!cwd) return null;
  const bridge = getActiveBridge();
  return bridge instanceof WorkspaceRuntimeClient
    ? bridge.fileReferencePath(cwd, path)
    : relativeWorkspaceFilePath(cwd, path);
}

interface ChangesQuery {
  workspaceId: string;
  path: string;
  baseBranch: string;
  /** The repository Changes has to show for it, in a workspace of several. */
  show?: { workspace: Workspace; repository: WorkspaceRepository };
}

/** Changes shows one repository of a workspace of several at a time. */
export function showRepository(workspace: Workspace, repository: WorkspaceRepository): void {
  useWorkspaceStore.getState().dispatch({ type: "SET_CURRENT_REPOSITORY", workspaceId: workspace.id, repository: repository.repository });
}

function changesQuery(cwd: string, path: string): ChangesQuery {
  // The live union spans repositories; a separately registered nested owner
  // wins over its parent.
  const workspace = findWorkspaceForFolder(cwd, peekLiveWorkspaceUnion());
  const baseBranch = workspace?.baseBranch ?? "main";
  const cloud = parseCloudWorkspaceKey(cwd);
  if (cloud) {
    const inWorkspace = cloud.relativePath ? `${cloud.relativePath}/${path}` : path;
    const own = repositoryFile(workspace, inWorkspace);
    if (own && workspace) return { workspaceId: own.repository.target, path: own.path, baseBranch: own.repository.baseBranch,
      show: { workspace, repository: own.repository } };
    return { workspaceId: cloudWorkspaceKey(cloud), path: inWorkspace, baseBranch };
  }
  const root =
    workspace && isLocalMainWorkspace(workspace)
      ? workspace.repoRoot
      : (workspace?.path ?? cwd);
  return {
    workspaceId:
      workspace && !isLocalMainWorkspace(workspace) ? workspace.id : root,
    path:
      relativeWorkspaceFilePath(root, `${cwd.replace(/\/+$/, "")}/${path}`) ??
      path,
    baseBranch,
  };
}

/** A diff pill always owns a Changes destination. A confirmed Branch list can
 * resolve an old rename path, but an absent row must not change the surface. */
function filePillChangesQuery(
  cwd: string,
  path: string,
  destination: FilePillDestination,
) {
  if (destination !== "changes") return null;
  const query = changesQuery(cwd, path);
  const sections = readChangesSections(
    changesSnapshotKey(query.workspaceId, { kind: "all" }, query.baseBranch),
  );
  if (!sections) return query;
  const file = findRequestedChange(
    sections.flatMap((section) => section.files),
    query.path,
  );
  return file ? { ...query, path: file.path } : query;
}

/** Exact saved/tool paths need no filesystem search or read before navigation.
 * The existing viewer owns missing-file and unavailable-workspace states. */
export function buildFilePillOpenAction(
  tabs: WorkbenchTab[],
  path: string,
  scope: string,
  destination: FilePillDestination = "file",
  activeId?: string | null,
): Action {
  if (destination === "changes") {
    const tab = tabs.find((item) => item.type === "changes");
    const updates = {
      filePath: path,
      diff: true,
      diffScope: "all" as const,
      diffSha: undefined,
      diffHistory: undefined,
      turnChatId: undefined,
      turnId: undefined,
      discardable: false,
      isNewFile: false,
      viewerMode: undefined,
      changesRequestedFile: path,
      changesRequestNonce: nextChangesRequestNonce(),
    };
    if (tab && (!isWorkbenchEditorDirty(tab.id) || tab.filePath === path))
      return { type: "OPEN_WORKBENCH_TAB", id: tab.id, scope, updates };
    if (!tab)
      return {
        type: "ADD_WORKBENCH_TAB",
        scope,
        tab: { ...createChangesTab(), ...updates },
      };
    // A legacy Changes editor may still hold a draft. Keep it mounted and
    // open the requested diff separately instead of replacing that draft.
  }
  const action = buildDirectFileOpenAction(tabs, path, {
    scope,
    preferredExistingTabId: activeId,
    literalPath: true,
  });
  const intent = {
    fileGroup: undefined,
    diff: destination === "changes",
    diffScope: "all" as const,
    diffSha: undefined,
    diffHistory: undefined,
    turnChatId: undefined,
    turnId: undefined,
    discardable: false,
    isNewFile: false,
    viewerMode: undefined,
  };
  if (action.type === "ACTIVATE_WORKBENCH_TAB")
    return {
      type: "OPEN_WORKBENCH_TAB",
      id: action.id,
      scope,
      updates: intent,
    };
  if (action.type === "OPEN_WORKBENCH_TAB")
    return { ...action, updates: { ...action.updates, ...intent } };
  if (action.type === "ADD_WORKBENCH_TAB")
    return { ...action, tab: { ...action.tab, ...intent } };
  return action;
}

export function openFilePill(
  folder: string | null | undefined,
  rawPath: string,
  destination: FilePillDestination = "file",
): void {
  const named = filePillPath(folder, rawPath);
  if (!folder || !named) return;
  // The side tabs are the workspace's, also for a file that one of its repositories names.
  const { folder: cwd, path } = inWorkspaceFolder(folder, named);
  const scope = workbenchScopeForFolder(cwd);
  const state = useWorkspaceStore.getState();
  const current = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
  const candidate = filePillChangesQuery(cwd, path, destination);
  const changes = current.tabs.find((tab) => tab.type === "changes");
  // A legacy Changes draft owns its current path and comparison. Open the
  // other tool's source using the chat-relative path, never the Git-relative
  // path that a separate Files tab would otherwise append to this cwd again.
  const query =
    candidate &&
    changes &&
    isWorkbenchEditorDirty(changes.id) &&
    changes.filePath !== candidate.path
      ? null
      : candidate;
  if (query?.show) showRepository(query.show.workspace, query.show.repository);
  if (query) setChangesScope(query.workspaceId, { kind: "all" });
  state.dispatch(
    buildFilePillOpenAction(
      current.tabs,
      query?.path ?? path,
      scope,
      query ? "changes" : "file",
      current.activeId,
    ),
  );
}

/** The repository a pull request comment belongs to, in a workspace of several: the one whose Review shows it, the one
 *  its pull request names, or the one on screen. */
function commentRepository(cwd: string, named: string | null | undefined): ChangesQuery["show"] {
  const workspace = findWorkspaceForFolder(cwd, peekLiveWorkspaceUnion());
  const list = workspace?.repositories ?? [];
  if (!workspace || list.length < 2) return undefined;
  const repository = list.find((entry) => entry.target === cwd) ??
    list.find((entry) => entry.repository.toLowerCase() === named?.toLowerCase()) ??
    selectCurrentRepository(useWorkspaceStore.getState(), workspace);
  return { workspace, repository };
}

/** Open Changes at a repository-relative path (a pull request comment's),
 *  whatever folder the chat sits in. `named`: the pull request's `owner/repo`.
 *  Returns the Changes owner, or null when Changes keeps a draft for another
 *  file and nothing was opened. */
export function openChangesAtRepositoryPath(
  cwd: string | null | undefined,
  repoPath: string,
  named?: string | null,
): string | null {
  if (!cwd || !repoPath) return null;
  const show = commentRepository(cwd, named);
  const scope = workbenchScopeForFolder(inWorkspaceFolder(cwd, repoPath).folder);
  const state = useWorkspaceStore.getState();
  const current = state.workbenchByScope[scope] ?? defaultScopeFor(scope);
  const workspaceId = show?.repository.target ?? changesQuery(cwd, "").workspaceId;
  const changes = current.tabs.find((tab) => tab.type === "changes");
  if (changes && isWorkbenchEditorDirty(changes.id) && changes.filePath !== repoPath)
    return null;
  if (show) showRepository(show.workspace, show.repository);
  setChangesScope(workspaceId, { kind: "all" });
  state.dispatch(
    buildFilePillOpenAction(current.tabs, repoPath, scope, "changes", current.activeId),
  );
  return workspaceId;
}

export function warmFilePill(
  cwd: string | null | undefined,
  rawPath: string,
  destination: FilePillDestination = "file",
): void {
  const path = filePillPath(cwd, rawPath);
  if (!cwd || !path) return;
  const query = filePillChangesQuery(cwd, path, destination);
  if (query) {
    // Passive transcript intent never wakes a sleeping cloud computer.
    if (!parseCloudWorkspaceKey(cwd))
      prefetchWorkspaceFileDiff({ ...query, diffScope: "all" });
  } else if (!hasPendingFilePreview(cwd, path)) prefetchWorkspaceFileRead(cwd, path);
}
