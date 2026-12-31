import { localChatOpened } from "./local-chat-notifications";
import { useCallback } from "react";

import { useAgentSessions } from "../features/agent/sessions-hooks";
import { newestUnreadChatInFolder } from "../features/agent/chat-unread";
import { spawnDefaultChatForWorkspace } from "./spawn-default-chat";
import {
  selectChatToRestoreForFolder,
  useWorkspaceDispatch,
  useWorkspaceStore,
} from "./store";
import {
  prefetchWorkspaceSurface,
  type WorkspaceNavigationTarget,
} from "../shell/prefetch-workspace-surface";
import { prepareChatView } from "../shell/conversation/chat-intent";
import { resolveWorkspacePresentationKind } from "./workspace-resolution";
import { pendingWorkspaceMode, usePendingWorkspacesStore } from "./pending-workspaces";
import type { WorkspaceListFilter } from "./workspace-list-filter";
import { workspaceIsReadOnly } from "./workspace-history";
import { isRemoteDestinationValue } from "./remote-destination";
import { cloudFolderIsReader } from "./cloud-workspace-creators";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { getActiveBridge } from "../platform/bridge/active-bridge";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { hasCloudWorkspaceAccountAccess, useCloudWorkspaceAccountAccess } from "../features/team/cloud-workspace-account-access";
import { requestCloudWorkspaceOpen } from "./cloud-workspace-open-intent";
import { requestNavigationFocus } from "../shared/ui/navigation-focus";

interface OpenWorkspaceOptions {
  /** Publish a repository-filter change with the workspace destination in the
   * same store snapshot. Normal opens omit this and let the reducer preserve
   * Grouped/Ungrouped/Active or follow the destination from a repository-only
   * view. */
  workspaceListFilter?: WorkspaceListFilter;
  /** A link opens a cloud workspace without starting it: its history shows,
   * and the first click or key inside it starts it (cloud-workspace-lifecycle). */
  wake?: false;
  /** A link names a single destination chat, including while history loads. */
  chatId?: string;
}

/** Open a workspace: switch to the workspace view and land on the chat the user
 *  last had there (else any chat at that path, else auto-spawn the starred
 *  agent's default chat). Mirrors repository panel's handleSelectWorkspace but ALSO flips
 *  activePage back to "workspace" — required when opening from a full-window page
 *  like the Dashboard, where the 3-column workspace view isn't mounted. */
export function useOpenWorkspace(): (
  workspace: WorkspaceNavigationTarget,
  options?: OpenWorkspaceOptions,
) => void {
  const dispatch = useWorkspaceDispatch();
  const sessions = useAgentSessions();
  const cloudComputerV2 = useCloudWorkspaceAccountAccess();
  return useCallback(
    (workspace: WorkspaceNavigationTarget, options?: OpenWorkspaceOptions) => {
      requestNavigationFocus();
      // A teammate's workspace this account only reads opens like history: no
      // warm-up, wake or new chat. So does one whose archive is in flight, and one
      // on a paired computer.
      const historyOnly = workspaceIsReadOnly(workspace) ||
        (workspace.id !== undefined && workspace.id in usePendingWorkspacesStore.getState().archiveIntents) ||
        cloudFolderIsReader(workspace.path) || isRemoteDestinationValue(workspace.path);
      const presentationKind = resolveWorkspacePresentationKind({
        confirmedKind: workspace.kind,
        requestedKind: pendingWorkspaceMode(workspace.id),
        folder: workspace.path,
      });
      // A Design-mode workspace is an ordinary public destination. Opening it
      // publishes the Design surface directly and never revives coding chat.
      // Pointer/focus intent normally starts these reads earlier; repeat here
      // for keyboard/programmatic navigation. Both paths dedupe by exact key.
      if (!historyOnly) prefetchWorkspaceSurface(workspace);
      if (presentationKind === "design" && !historyOnly) {
        // A previous build may have persisted coding chats for this path.
        // Keep those rows dormant and publish the design destination without a
        // chat identity so opening it can never resume the coding harness.
        dispatch({
          type: "OPEN_WORKSPACE",
          folder: workspace.path,
          repoRoot: workspace.repoRoot,
          chatId: null,
          validationPending: workspace.validationPending,
          workspaceListFilter: options?.workspaceListFilter,
        });
        if (cloudComputerV2 && options?.wake !== false && isCloudWorkspace(workspace.path) && hasCloudWorkspaceAccountAccess(parseCloudWorkspaceKey(workspace.path)?.organizationId)) requestCloudWorkspaceOpen(workspace.path);
        return;
      }
      // A chat that finished unread there, so opening reads it; else the
      // last-viewed chat (validated), else the most-recent live one.
      const state = useWorkspaceStore.getState();
      const linkedChatId = options?.chatId;
      const fallbackId = linkedChatId
        ? state.chats.find(chat => chat.id === linkedChatId && chat.folder === workspace.path &&
            !chat.archived && chat.kind !== "terminal")?.id ?? null
        : (historyOnly ? null : newestUnreadChatInFolder(state.chats, workspace.path)) ??
          selectChatToRestoreForFolder(state, workspace.path);
      const bridge = getActiveBridge();
      const chatHydrationPending = !fallbackId && (
        useWorkspaceStore.getState().pendingChatHydrationFolder === workspace.path ||
        (isCloudWorkspace(workspace.path) &&
          (!(bridge instanceof WorkspaceRuntimeClient) || !bridge.hasChatSnapshot(workspace.path)))
      );
      if (fallbackId) {
        void sessions.hydrateChat(fallbackId);
        if (!historyOnly) prepareChatView(fallbackId);
      }
      // Route + target become visible in one external-store snapshot. When no
      // chat exists yet, clearing the prior id and setting the new folder in
      // this same commit prevents old transcript/chrome from leaking through.
      dispatch({
        type: "OPEN_WORKSPACE",
        folder: workspace.path,
        repoRoot: workspace.repoRoot,
        chatId: fallbackId,
        ...(linkedChatId ? { linkedChatId } : {}),
        ...(chatHydrationPending ? { chatHydrationPending: true } : {}),
        validationPending: workspace.validationPending,
        workspaceListFilter: options?.workspaceListFilter,
      });
      if (cloudComputerV2 && options?.wake !== false && !historyOnly && isCloudWorkspace(workspace.path) &&
          hasCloudWorkspaceAccountAccess(parseCloudWorkspaceKey(workspace.path)?.organizationId)) requestCloudWorkspaceOpen(workspace.path);
      if (fallbackId) {
        const opened = state.chats.find(chat => chat.id === fallbackId && chat.folder === workspace.path);
        if (opened && !historyOnly && state.activeChatId !== fallbackId) localChatOpened(opened);
        return;
      }
      // A cold remembered target is visible immediately, but creating a chat
      // mutates durable data. Wait for its exact repository list to confirm the
      // worktree; Conversation pane's selection keeper spawns after resolution succeeds.
      if (linkedChatId || workspace.validationPending || chatHydrationPending || historyOnly) return;
      void spawnDefaultChatForWorkspace({
        folder: workspace.path,
        sessions,
        dispatch,
      });
    },
    [dispatch, sessions, cloudComputerV2],
  );
}
