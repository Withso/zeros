import type { TurnInfo } from "@/renderer/platform/turns";
import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";
import { useWorkspaceStore } from "@/renderer/state/store";
import { workbenchScopeForFolder } from "@/renderer/state/workspace-store";
import { peekLiveWorkspaceUnion } from "@/renderer/state/use-projects";
import { findWorkspaceForFolder } from "@/renderer/state/workspace-resolution";
import { isLocalMainWorkspace } from "@/renderer/state/local-main-workspace";
import { createChangesTab, defaultScopeFor } from "./tab-model";
import { nextChangesRequestNonce, showRepository } from "./file-pill-navigation";
import { repositoryFile } from "@/renderer/state/workspace-repositories";
import { setChangesScope } from "./tabs/changes-filter-store";
import { changesSnapshotKey, readChangesSections, writeChangesSections } from "./tabs/changes-snapshot-cache";
import { isWorkbenchEditorDirty } from "./tabs/code-editor/editor-state";
import { prefetchWorkspaceFileDiff } from "../workspace-file-data-cache";

function destination(turn: TurnInfo) {
  if (!turn.folder || !turn.files.length) return null;
  const workspace = findWorkspaceForFolder(turn.folder, peekLiveWorkspaceUnion());
  const workspaceId = workspace && isLocalMainWorkspace(workspace)
    ? workspace.repoRoot
    : turn.workspaceId ?? workspace?.id ?? turn.folder;
  const identity = { chatId: turn.chatId, turnId: turn.turnId };
  return { workspace, workspaceId, baseBranch: workspace?.baseBranch ?? "main",
    history: { kind: "turn-range" as const, from: identity, to: identity },
    scope: workbenchScopeForFolder(turn.folder) };
}

type TurnTarget = NonNullable<ReturnType<typeof destination>>;
/** A turn's files by where Changes lists them: one repository at a time in a workspace of several, by their paths in it. */
function changesLists(target: TurnTarget, turn: TurnInfo) {
  const lists = new Map<string, { workspaceId: string; baseBranch: string; files: TurnInfo["files"] }>();
  for (const file of turn.files) {
    const own = repositoryFile(target.workspace, file.path), workspaceId = own?.repository.target ?? target.workspaceId;
    const list = lists.get(workspaceId) ?? { workspaceId, baseBranch: own?.repository.baseBranch ?? target.baseBranch, files: [] };
    list.files.push(own ? { ...file, path: own.path } : file);
    lists.set(workspaceId, list);
  }
  return [...lists.values()];
}

/** Explicit historical identity, even when this is currently the latest turn.
 * Navigation never waits for a Git read or borrows the active owner's scope. */
export function openTurnChanges(turn: TurnInfo, path?: string): void {
  const target = destination(turn);
  // Without a named file the first one that Changes can show: not one beside the repositories, in the project folder.
  const selected = path === undefined ? turn.files.find(file => repositoryFile(target?.workspace, file.path)) ?? turn.files[0]
    : turn.files.find(file => file.path === path);
  if (!target || !selected) return;
  const state = useWorkspaceStore.getState();
  const current = state.workbenchByScope[target.scope] ?? defaultScopeFor(target.scope);
  const tab = current.tabs.find((item) => item.type === "changes");
  const own = repositoryFile(target.workspace, selected.path);
  // Every repository the turn touched gets its list, so its menu leads to the rest of the same turn.
  for (const list of changesLists(target, turn)) {
    // Seed the turn's file list for an instant first frame, but never replace
    // diffs already loaded for exactly these files: their heights would collapse
    // and move the requested file away from the viewport.
    const cached = readChangesSections(changesSnapshotKey(list.workspaceId, target.history, list.baseBranch));
    const cachedPaths = cached?.flatMap((section) => section.files.map((file) => file.path));
    const loaded = cachedPaths?.length === list.files.length &&
      list.files.every((file) => cachedPaths.includes(file.path));
    if (!loaded)
      writeChangesSections(list.workspaceId, target.history, [{
        kind: "committed", title: null,
        files: list.files.map((file) => ({ ...file, patch: "", binary: false, committed: true })),
      }], list.baseBranch);
    setChangesScope(list.workspaceId, target.history);
  }
  if (own && target.workspace) showRepository(target.workspace, own.repository);
  const updates = {
    filePath: own?.path ?? selected.path, diff: true, diffScope: "history" as const,
    diffHistory: target.history, diffSha: undefined, turnChatId: undefined, turnId: undefined,
    discardable: false, isNewFile: false, viewerMode: undefined,
    // A clicked file is scrolled to even over a restored reading position.
    changesRequestedFile: path === undefined ? undefined : own?.path ?? path,
    ...(path !== undefined ? { changesRequestNonce: nextChangesRequestNonce() } : {}),
  };
  if (tab) state.dispatch({ type: "OPEN_WORKBENCH_TAB", scope: target.scope, id: tab.id,
    updates: isWorkbenchEditorDirty(tab.id) ? undefined : updates });
  else state.dispatch({ type: "ADD_WORKBENCH_TAB", scope: target.scope, tab: { ...createChangesTab(), ...updates } });
}

export function warmTurnChanges(turn: TurnInfo): void {
  // Passive transcript intent must not wake a sleeping VM. The explicit Review
  // action uses the normal cloud workbench connection and loading behavior.
  if (isCloudWorkspace(turn.folder)) return;
  const target = destination(turn);
  if (target) prefetchWorkspaceFileDiff({ workspaceId: target.workspaceId, path: turn.files[0].path,
    diffScope: "history", diffHistory: target.history });
}
