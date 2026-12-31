// ──────────────────────────────────────────────────────────
// Conversation pane — persistent non-terminal chat deck
// ──────────────────────────────────────────────────────────
//
// ChatPane owns geometry only. Transcript/composer trees live here, above the
// recursive pane layout, and portal into store-owned pane hosts. Switching a
// chat or workspace therefore reparents/reveals completed DOM instead of
// destroying markdown, TipTap, footer pills, scroll state, and syntax output.
// The deck is globally bounded; closed chats leave immediately.
// ──────────────────────────────────────────────────────────

import React, { useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";

import { cn } from "../../shared/ui/cn";
import {
  type ChatThread,
  selectActiveFolder,
  useActivePage,
  useWorkspaceStore,
} from "../../state/store";
import { DEFAULT_PANE_LAYOUT, paneForChat } from "../../state/chat-panes";
import { useChatPanesStore } from "../../state/chat-panes-store";
import { workbenchScopeForFolder } from "../../state/workspace-store";
import { chatIdsHostedBy } from "../workbench/tab-model";
import { ChatView } from "./chat-view";
import { usePanePortalsStore } from "./pane-portal-store";
import { useRetainedViewKeySet } from "../use-retained-view-keys";
import { usePreparedChatId } from "./chat-intent";
import { useAgentSessions } from "../../features/agent/sessions-hooks";
import { setChatsInView } from "../../features/agent/chat-unread";
import { setWorkspaceInView } from "../../platform/notify-user";
import type { Workspace } from "../../platform/git";
import {
  useArchivedWorkspaces,
  useLiveWorkspaces,
  useProjects,
} from "../../state/use-projects";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import { readOnlyWorkspaceForFolder } from "../../state/workspace-history";
import { useCloudNoCreatorLookup, useCloudReaderLookup } from "../../state/cloud-workspace-creators";
import { TeamSharingReadOnlyBar } from "../team-sharing-read-only-bar";
import { NoCreatorBar } from "../no-creator-bar";
import { WorkspaceHistoryBar } from "../workspace-history-bar";
import { RemoteChatDock } from "../../features/remote-hosts/remote-chat-dock";
import { useComputersActive } from "../../features/remote-hosts/computers-gate";

const MAX_RETAINED_CHAT_VIEWS = 12;
const NO_CHATS: readonly string[] = [];

export function ChatDeck({
  workspace = null,
}: { workspace?: Workspace | null } = {}) {
  const sessions = useAgentSessions();
  const remoteActive = useComputersActive();
  const allChats = useWorkspaceStore(
    useShallow((state) =>
      state.chats.filter((chat) => chat.kind !== "terminal"),
    ),
  );
  const { workspaces: live } = useLiveWorkspaces();
  const { workspaces: archived } = useArchivedWorkspaces();
  const { projects } = useProjects();
  const workspaceOwners = useMemo(() => {
    const rows = new Map(archived.map((row) => [row.id, row]));
    for (const row of live) rows.set(row.id, row);
    // The route's authoritative owner wins over a stale aggregate response.
    if (workspace) rows.set(workspace.id, workspace);
    return Array.from(rows.values());
  }, [live, archived, workspace]);
  const historyOwners = useMemo(
    () =>
      new Map(
        allChats.map((chat) => [
          chat.id,
          readOnlyWorkspaceForFolder(chat.folder, workspaceOwners, projects),
        ]),
      ),
    [allChats, workspaceOwners, projects],
  );
  // A side chat's Workbench tab owns its only view; never mount it twice.
  // History mode has no Workbench, so its side chats stay in the deck.
  const workbenchByScope = useWorkspaceStore((state) => state.workbenchByScope);
  const chats = useMemo(
    () =>
      allChats.filter((chat) => {
        if (historyOwners.get(chat.id)) return true;
        return !chat.archived &&
          !chatIdsHostedBy(workbenchByScope[workbenchScopeForFolder(chat.folder)]?.tabs).has(chat.id);
      }),
    [allChats, historyOwners, workbenchByScope],
  );
  const activeFolder = useWorkspaceStore(selectActiveFolder);
  const activePage = useActivePage();
  // Team sharing: a teammate's workspace reads like history, with its own bar.
  const isReaderFolder = useCloudReaderLookup();
  const isNoCreatorFolder = useCloudNoCreatorLookup();
  const pendingAutoSend = useWorkspaceStore((state) => state.pendingAutoSend);
  const paneSlots = usePanePortalsStore((state) => state.panes);
  const layoutsByFolder = useChatPanesStore((state) => state.byFolder);
  const preparedChatId = usePreparedChatId();

  const availableChatIds = useMemo(
    () => new Set(chats.map((chat) => chat.id)),
    [chats],
  );
  const displayedChatIds = useMemo(() => {
    if (!activeFolder) return [];
    return chats
      .filter(
        (chat) =>
          (workspace && historyOwners.get(chat.id)?.id === workspace.id) ||
          chat.folder === activeFolder,
      )
      .filter((chat) => {
        const folder = historyOwners.get(chat.id)?.path ?? chat.folder;
        const layout = layoutsByFolder[folder] ?? DEFAULT_PANE_LAYOUT;
        const paneId = paneForChat(layout, chat.id);
        return paneSlots[paneId]?.activeChatId === chat.id;
      })
      .map((chat) => chat.id);
  }, [
    activeFolder,
    chats,
    historyOwners,
    workspace,
    layoutsByFolder,
    paneSlots,
  ]);
  // The chats actually on screen read at once; an agent finishing in any
  // other chat marks it unread (chat-unread.ts). Off the workspace page
  // nothing is on screen.
  const chatsInView = activePage === "workspace" ? displayedChatIds : NO_CHATS;
  useEffect(() => {
    setChatsInView(chatsInView);
  }, [chatsInView]);
  useEffect(() => () => setChatsInView(NO_CHATS), []);
  const localWorkspaceInView = activePage === "workspace" && workspace?.id.startsWith("ws_") ? workspace.id : null;
  useEffect(() => {
    setWorkspaceInView(localWorkspaceInView);
  }, [localWorkspaceInView]);
  useEffect(() => () => setWorkspaceInView(null), []);
  const queuedChatIds = useMemo(
    () => Object.keys(pendingAutoSend).filter((id) => !historyOwners.get(id)),
    [pendingAutoSend, historyOwners],
  );
  const chatIdsToRetain = useMemo(() => {
    // Queued prepared-workspace chats stay mounted even after the user creates
    // and navigates to another workspace, so each exact first message can
    // hydrate/spawn/drain. Visible and pointer-prepared surfaces come last and
    // therefore retain priority under the global bound; excess queued chats
    // drain in bounded batches and automatically make room for older intents.
    const active = [...queuedChatIds];
    if (preparedChatId && !historyOwners.get(preparedChatId))
      active.push(preparedChatId);
    active.push(...displayedChatIds);
    return active;
  }, [displayedChatIds, preparedChatId, queuedChatIds, historyOwners]);
  const retainedChatIds = useRetainedViewKeySet(
    chatIdsToRetain,
    MAX_RETAINED_CHAT_VIEWS,
    availableChatIds,
  );
  const chatsById = useMemo(
    () => new Map(chats.map((chat) => [chat.id, chat] as const)),
    [chats],
  );
  const setRetainedChatIds = sessions.setRetainedChatIds;
  const setRetainedChatIdsRef = useRef(setRetainedChatIds);
  setRetainedChatIdsRef.current = setRetainedChatIds;

  // Publish only the COMMITTED deck. The eviction action runs in a passive
  // effect, after removed ChatViews have flushed drafts/queue holds and after
  // newly-retained views exist. Recent switching remains the exact same 12-view
  // DOM deck; this merely bounds the transcript arrays behind older slots.
  // The active workspace's side chat tabs mount their own views; keep their
  // transcripts too.
  const activeWorkbenchTabs = activeFolder ? workbenchByScope[workbenchScopeForFolder(activeFolder)]?.tabs : undefined;
  const sessionRetainedChatIds = useMemo(() => {
    const hosted = chatIdsHostedBy(activeWorkbenchTabs);
    return hosted.size === 0 ? retainedChatIds : [...new Set([...retainedChatIds, ...hosted])];
  }, [activeWorkbenchTabs, retainedChatIds]);
  useEffect(() => {
    setRetainedChatIds(sessionRetainedChatIds);
  }, [sessionRetainedChatIds, setRetainedChatIds]);
  useEffect(() => () => setRetainedChatIdsRef.current([]), []);

  return (
    <>
      {retainedChatIds.map((chatId) => {
        const chat = chatsById.get(chatId);
        if (!chat) return null;
        const historyWorkspace = historyOwners.get(chat.id);
        const reader = !historyWorkspace && isReaderFolder(chat.folder);
        const remote = isRemoteDestinationValue(chat.folder);
        // A chat on a paired host has its own dock: its messages go through this device's queue for that host.
        const readOnly = !!historyWorkspace || reader || remote;
        const layoutFolder = historyWorkspace?.path ?? chat.folder;
        const layout = layoutsByFolder[layoutFolder] ?? DEFAULT_PANE_LAYOUT;
        const paneId = paneForChat(layout, chat.id);
        const slot = paneSlots[paneId];
        // A chat joins the deck only after its pane has committed a stable host.
        // The host remains owned by the store while inactive. One exception is
        // an exact queued create intent whose old split-pane host no longer
        // exists after navigation: mount it in a layout-inert fallback so its
        // persisted TipTap document can still start and drain. Never use this
        // fallback for ordinary retained views.
        if (!slot?.host) {
          if (readOnly || pendingAutoSend[chat.id] === undefined) return null;
          return (
            <div key={chat.id} hidden {...{ inert: "" }} aria-hidden="true">
              <ChatView chatId={chat.id} surfaceActive={false} />
            </div>
          );
        }
        const isActive =
          activePage === "workspace" &&
          (chat.folder === activeFolder ||
            (!!historyWorkspace && historyWorkspace.id === workspace?.id)) &&
          slot.activeChatId === chat.id;
        const layer = (
          <div
            // Hidden retained chats keep full layout (visibility retention),
            // but a seam drag must not re-wrap 11 invisible transcripts per
            // frame — the freeze pin rides the same conditional as `inert`.
            // See resize-gesture-freeze.ts.
            {...(!isActive
              ? { inert: "", "data-zeros-resize-freeze": "" }
              : {})}
            data-zeros-root=""
            className={cn(
              // --pane-bg is the chat-WINDOW fill, inherited from the pane
              // this layer is portaled into: bg1 on every pane, the plain app
              // canvas. Split panes tell focus apart by their edge and an
              // unfocused pane's dim (ChatPane). See --pane-bg in zeros-tokens.css.
              "absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden bg-(--pane-bg)",
              isActive
                ? "pointer-events-auto visible"
                : "pointer-events-none invisible",
            )}
            aria-hidden={!isActive}
          >
            <RetainedChat
              chat={chat}
              isActive={isActive}
              preparing={!readOnly && preparedChatId === chat.id && !isActive}
              readOnly={readOnly}
              paneId={paneId}
              historyWorkspace={historyWorkspace}
              noCreator={!historyWorkspace && isNoCreatorFolder(chat.folder)}
              reader={reader}
              remoteDock={remote && remoteActive}
            />
          </div>
        );
        return createPortal(layer, slot.host, chat.id);
      })}
    </>
  );
}

// Build replacement bars inside the memo boundary so an unrelated pane
// selection also leaves remote and read-only transcripts alone.
const RetainedChat = React.memo(function RetainedChat({
  chat, isActive, preparing, readOnly, paneId, historyWorkspace, noCreator, reader, remoteDock,
}: {
  chat: ChatThread;
  isActive: boolean;
  preparing: boolean;
  readOnly: boolean;
  paneId: string;
  historyWorkspace: Workspace | null | undefined;
  noCreator: boolean;
  reader: boolean;
  remoteDock: boolean;
}) {
  return (
    <ChatView
      chatId={chat.id}
      surfaceActive={isActive}
      preparing={preparing}
      readOnly={readOnly}
      paneId={paneId}
      composerReplacement={
        historyWorkspace ? (
          <WorkspaceHistoryBar key={historyWorkspace.id} workspace={historyWorkspace} surfaceActive={isActive} />
        ) : noCreator ? (
          <NoCreatorBar folder={chat.folder} surfaceActive={isActive} />
        ) : reader ? (
          <TeamSharingReadOnlyBar folder={chat.folder} surfaceActive={isActive} />
        ) : remoteDock ? (
          <RemoteChatDock key={chat.id} chat={chat} surfaceActive={isActive} paneId={paneId} />
        ) : null
      }
    />
  );
});
