// The Workbench Agents tab: the open workspace's parent sessions that have a
// child session or a native subagent, as tabs that float above their
// children, grouped like the sidebar's Group › Status into cards (Needs you,
// Working, Idle, Archived). Each child is a two-line row:
// its status dot or loader in the agent icon's place, then line 2 with the
// status word or time, PR marks and, for a child elsewhere, where it runs.
// Side chats are Workbench tabs of their own and never appear here. The
// parent's background shell commands get a card of their own; one opens as a
// read-only output view in place of the list.

import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Bot, SquareTerminal, Terminal } from "lucide-react";
import { useBackgroundCommands, useOpenBackgroundCommand, type BackgroundCommand } from "../../../features/agent/background-commands";
import { BackgroundCommandOutput, COMMAND_STATE_LABEL } from "./background-command-output";
import { AgentActivityIndicator } from "../../../features/agent/agent-activity-indicator";
import { chatAgentActivity, cloudSendInFlight } from "../../../features/agent/agent-activity";
import { AgentIcon } from "../../../features/agent/agent-icon";
import { chatUnreadState, subscribeChatUnread, type ChatUnread } from "../../../features/agent/chat-unread";
import { formatCompactAge } from "../../../features/agent/format-age";
import { useNativeSubagentOwners, useNativeSubagents, type NativeSubagent } from "../../../features/agent/native-subagents";
import { useStatusNotes } from "../../../features/agent/chat-status-note";
import { awaitingKindOfChat, useSessionsStore } from "../../../features/agent/sessions-store";
import { sessionViewChatId } from "../../../features/agent/side-chat";
import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import type { Workspace } from "../../../platform/git";
import { cn } from "../../../shared/ui/cn";
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from "../../../shared/ui/primitives";
import { openSession } from "../../../state/open-session";
import { buildSessionTree, sessionDescendantIds, sessionRootId, type SessionNode } from "../../../state/session-tree";
import { setupFailureShown, useSetupFailureAcknowledgements } from "../../../state/setup-failure-acknowledgements";
import { selectActiveFolder, useWorkspaceDispatch, useWorkspaceStore, type ChatThread } from "../../../state/store";
import { useActiveWorkspace } from "../../../state/use-active-workspace";
import { useLiveWorkspaces } from "../../../state/use-projects";
import { findWorkspaceForFolder } from "../../../state/workspace-resolution";
import { useActiveChatId, useChats, workbenchScopeForFolder } from "../../../state/workspace-store";
import { sessionName } from "../../conversation/session-switcher";
import { SidebarGroupHeader } from "../../sidebar-group-header";
import { useCloudAsleepWorkspaceIds, useCloudErrorWorkspaceIds, useCloudWorkspaceStatus } from "../../sidebar-cloud-mark";
import { prMarkGroups, workspacePullRequests, type SidebarPullRequest } from "../../sidebar-view-model";
import { SidebarPlacementIcon, SidebarPrMarks, SidebarStatusWord, sidebarStatusDot, sidebarStatusText } from "../../sidebar-workspace-row-meta";
import { horizontalOverflow } from "../../workspace-tabs";
import type { WorkbenchTab } from "../tab-model";
import { useWorkbenchStatusSource } from "../tab-status";
import {
  agentsRowSignal,
  agentsGroupOf,
  agentsParentRoots,
  agentsRowPlace,
  agentsRowStatus,
  groupAgentsRows,
  type AgentsGroupId,
  type AgentsRowPlace,
  type AgentsRowSignal,
  type AgentsSessionStatus,
} from "./agents-tab-model";
import { useChatTranscriptSummaries } from "../../../features/agent/use-chat-transcript-summaries";
import { chatHistoryActivityAt } from "../../conversation/chat-history";

/** One status per id, behind a primitive selector so unrelated session
 *  updates do not re-render the tab. */
export function useSessionStatuses(ids: readonly string[]): readonly AgentsSessionStatus[] {
  const key = useSessionsStore((state) => ids.map((id) => {
    const awaiting = awaitingKindOfChat(state, id);
    if (awaiting) return awaiting;
    return chatAgentActivity(state.sessions[id], state.pendingLocalTurns[id]) === "running" ? "running" : "idle";
  }).join(","));
  return useMemo(() => (key ? (key.split(",") as AgentsSessionStatus[]) : []), [key]);
}

/** Which of these chats finished off screen, as one primitive. */
function useUnreadIds(ids: readonly string[]): ReadonlyMap<string, ChatUnread> {
  const key = useSyncExternalStore(
    subscribeChatUnread,
    () => ids.map(id => {
      const mark = chatUnreadState(id);
      return mark === "failed" ? "f" : mark ? "1" : "0";
    }).join(""),
    () => "",
  );
  return useMemo(() => new Map(ids.map((id, i) => [id, key[i] === "f" ? "failed" : key[i] === "1"])), [ids, key]);
}

/** Which of these chats have a cloud send this Mac still holds (cloudSendInFlight), as one primitive. */
function useCloudSendingIds(ids: readonly string[]): ReadonlySet<string> {
  const key = useSessionsStore((state) =>
    ids.filter((id) => cloudSendInFlight(state.sessions[id], state.pendingLocalTurns[id])).join("\u0001"));
  return useMemo(() => new Set(key ? key.split("\u0001") : []), [key]);
}

const NO_IDS: readonly string[] = [];
const NO_CLOUD_FOLDERS: readonly { id: string; path: string }[] = [];
const NO_PLACE: AgentsRowPlace = { separate: false, cloud: false, project: null };

function descendants(node: SessionNode): ChatThread[] {
  return node.children.flatMap((child) => [child.chat, ...descendants(child)]);
}

interface AgentsRowItem {
  key: string;
  kind: "session" | "native" | "terminal";
  name: string;
  agentId: string | null;
  /** The chat the row opens: a native subagent opens the session that started it. */
  openId: string;
  signal: AgentsRowSignal;
  group: AgentsGroupId;
  place: AgentsRowPlace;
  /** The child workspace's folder, for its cloud status. */
  placeFolder: string | null;
  pulls: readonly SidebarPullRequest[];
  updatedAt: number;
  viewing: boolean;
}

export function AgentsTab({ active, scope }: { tab: WorkbenchTab; active: boolean; scope?: string }) {
  const activeFolder = useWorkspaceStore(selectActiveFolder);
  const folder = scope ?? activeFolder ?? "";
  const chats = useChats();
  const focusedId = useActiveChatId();
  // A focused side chat leaves the tab on the chat column's own session.
  const viewingId = sessionViewChatId(chats, focusedId, folder);
  const dispatch = useWorkspaceDispatch();
  const { workspace: currentWorkspace } = useActiveWorkspace();
  // The live list is the sidebar's shared cache; archived workspaces are not
  // fetched here, so a hidden tab stays inert. An archived child workspace
  // still shows its placement, from its folder.
  const { workspaces: live } = useLiveWorkspaces();
  const acknowledged = useSetupFailureAcknowledgements();
  const tree = useMemo(() => buildSessionTree(chats, folder, { includeArchived: true }), [chats, folder]);
  const treeRootIds = useMemo(() => tree.roots.map((root) => root.chat.id), [tree]);
  // Hidden retained tabs stay inert: no transcript scans while inactive.
  const nativeOwners = useNativeSubagentOwners(active ? treeRootIds : NO_IDS);
  const rootCommands = useBackgroundCommands(active ? treeRootIds : NO_IDS);
  const listedOwners = useMemo(() => {
    if (rootCommands.length === 0) return nativeOwners;
    const owners = new Set(nativeOwners);
    for (const command of rootCommands) owners.add(command.chatId);
    return owners;
  }, [nativeOwners, rootCommands]);
  const roots = useMemo(() => agentsParentRoots(tree.roots, listedOwners), [tree, listedOwners]);
  const [picked, setPicked] = useState<string | null>(null);
  const viewingRoot = viewingId ? sessionRootId(tree, viewingId) : null;
  const parentId = (picked && roots.some((root) => root.chat.id === picked) ? picked : null)
    ?? (viewingRoot && roots.some((root) => root.chat.id === viewingRoot) ? viewingRoot : null)
    ?? roots[0]?.chat.id
    ?? null;
  const parent = parentId ? tree.byId.get(parentId) : undefined;
  const children = useMemo(() => (parent ? descendants(parent) : []), [parent]);
  const terminals = useMemo(
    () => chats.filter((chat) => chat.kind === "terminal" && !chat.archived && chat.folder === folder),
    [chats, folder],
  );
  // Every parent's descendants, so a tab can mark a child that needs you.
  const rootIds = useMemo(
    () => roots.map((root) => ({ id: root.chat.id, ids: sessionDescendantIds(root) })),
    [roots],
  );
  const allChildIds = useMemo(() => rootIds.flatMap((root) => root.ids), [rootIds]);
  // Hidden retained tabs stay inert: no status scans while inactive.
  const watchIds = active ? allChildIds : NO_IDS;
  const statuses = useSessionStatuses(watchIds);
  const unread = useUnreadIds(watchIds);
  const sending = useCloudSendingIds(watchIds);
  const statusOf = useMemo(() => new Map(watchIds.map((id, index) => [id, statuses[index] ?? "idle"])), [watchIds, statuses]);
  const ownerIds = useMemo(() => (parentId ? [parentId, ...children.map((chat) => chat.id)] : NO_IDS), [parentId, children]);
  const natives = useNativeSubagents(active ? ownerIds : NO_IDS);
  const commands = useBackgroundCommands(active ? ownerIds : NO_IDS);
  const commandScope = workbenchScopeForFolder(folder);
  const opened = useOpenBackgroundCommand((state) => state.byScope[commandScope]);
  const openedIds = useMemo(() => (opened ? [opened.chatId] : NO_IDS), [opened]);
  const openedCommand = useBackgroundCommands(active ? openedIds : NO_IDS).find((command) => command.taskId === opened?.taskId && command.canOpen !== false);
  // Every descendant's own workspace and place, for its row and for the
  // Needs you dot on its parent's tab.
  const places = useMemo(() => {
    const out = new Map<string, { place: AgentsRowPlace; own: Workspace | null }>();
    if (!active) return out;
    for (const id of allChildIds) {
      const chat = tree.byId.get(id)?.chat;
      if (!chat) continue;
      const child = findWorkspaceForFolder(chat.folder, live);
      const place = agentsRowPlace(chat, { folder, current: currentWorkspace ?? null, child, cloud: isCloudWorkspace(chat.folder) });
      out.set(id, { place, own: place.separate && child ? child : null });
    }
    return out;
  }, [active, allChildIds, tree, live, folder, currentWorkspace]);
  // A child in its own cloud workspace reads that machine's state by its
  // folder, as its row's label does, whether or not the live list has it yet.
  const childCloudFolders = useMemo(() => {
    const seen = new Set<string>();
    for (const [id, { place }] of places) {
      const chat = place.separate && place.cloud ? tree.byId.get(id)?.chat : undefined;
      if (chat) seen.add(chat.folder);
    }
    return seen.size ? [...seen].map((path) => ({ id: path, path })) : NO_CLOUD_FOLDERS;
  }, [places, tree]);
  const cloudErrors = useCloudErrorWorkspaceIds(childCloudFolders);
  const cloudAsleep = useCloudAsleepWorkspaceIds(childCloudFolders);
  const notes = useStatusNotes(active);
  const signalOf = useCallback((chat: ChatThread): AgentsRowSignal => {
    const { place, own } = places.get(chat.id) ?? { place: NO_PLACE, own: null };
    return agentsRowSignal(chat, {
      place,
      status: statusOf.get(chat.id) ?? "idle",
      unread: unread.get(chat.id) ?? false,
      setupFailed: !!own && setupFailureShown(own, acknowledged.has(own.id)),
      errorFolders: cloudErrors,
      asleepFolders: cloudAsleep,
      sending: sending.has(chat.id),
      note: notes.get(chat.id),
    });
  }, [places, statusOf, unread, acknowledged, cloudErrors, cloudAsleep, sending, notes]);
  // Hidden retained tabs read nothing; closed rows use the last message time.
  const { summaries } = useChatTranscriptSummaries(active && folder ? folder : null, null, active);
  // Stored chats stay browsable while a cloud runtime sleeps.
  useWorkbenchStatusSource({ pending: false, primary: true, hasContent: chats.length > 0 });

  const rows = useMemo<AgentsRowItem[]>(() => {
    const out: AgentsRowItem[] = [];
    for (const chat of children) {
      const { place, own } = places.get(chat.id) ?? { place: NO_PLACE, own: null };
      const signal = signalOf(chat);
      out.push({
        key: chat.id,
        kind: "session",
        name: sessionName(chat),
        agentId: chat.agentId ?? null,
        openId: chat.id,
        signal,
        group: agentsGroupOf(signal),
        place,
        placeFolder: place.separate && place.cloud ? chat.folder : null,
        pulls: own ? workspacePullRequests(own) : [],
        // A closed session's updatedAt is its close time; show when it was last used.
        updatedAt: chat.archived ? chatHistoryActivityAt(chat, summaries) : chat.updatedAt,
        viewing: chat.id === viewingId,
      });
    }
    for (const agent of natives) out.push(nativeRow(agent));
    for (const chat of terminals) {
      const signal: AgentsRowSignal = { status: "idle", unread: false };
      out.push({
        key: chat.id, kind: "terminal", name: sessionName(chat), agentId: chat.agentId ?? null, openId: chat.id,
        signal, group: "idle", place: NO_PLACE, placeFolder: null,
        pulls: [], updatedAt: chat.updatedAt, viewing: chat.id === viewingId,
      });
    }
    return out;
  }, [children, natives, terminals, places, signalOf, viewingId, summaries]);

  const needsYouByRoot = useMemo(() => new Set(rootIds.filter((root) => root.ids.some((id) => {
    const chat = tree.byId.get(id)?.chat;
    return !!chat && agentsGroupOf(signalOf(chat)) === "needs-you";
  })).map((root) => root.id)), [rootIds, tree, signalOf]);

  const groups = useMemo(() => groupAgentsRows(rows), [rows]);
  const select = (id: string) => openSession(dispatch, id);
  const openCommand = useCallback((command: BackgroundCommand) =>
    useOpenBackgroundCommand.getState().open(commandScope, command.chatId, command.taskId), [commandScope]);
  // Commands sit after the work that needs attention, before what is idle.
  const firstQuiet = groups.findIndex((group) => group.id !== "needs-you" && group.id !== "working");
  const split = firstQuiet === -1 ? groups.length : firstQuiet;

  if (openedCommand) {
    return (
      <div className="h-full min-h-0" data-agents-tab="">
        <BackgroundCommandOutput command={openedCommand} active={active}
          onBack={() => useOpenBackgroundCommand.getState().close(commandScope)} />
      </div>
    );
  }
  if (roots.length === 0 && terminals.length === 0) {
    return <div className="text-fg3 flex h-full items-center justify-center text-xs" data-agents-empty="">No agents yet</div>;
  }
  return (
    <div className="h-full min-h-0 overflow-y-auto px-2 pt-12 pb-2" data-agents-tab="">
      <Tabs value={parentId ?? ""} onValueChange={setPicked} className="mx-auto flex w-full max-w-130 min-w-0 flex-col gap-2">
        {roots.length > 0 && (
          <AgentsParentStrip active={active} tabsKey={roots.map((root) => root.chat.id).join("\u0001")}>
            {roots.map((root) => (
              <TabsTrigger key={root.chat.id} variant="chrome" value={root.chat.id} className="max-w-48" data-agents-parent={root.chat.id}>
                <span className="min-w-0 truncate">{sessionName(root.chat)}</span>
                {needsYouByRoot.has(root.chat.id) && (
                  <span className="bg-orange-text size-1.5 shrink-0 rounded-full" role="img" aria-label="A child needs you" />
                )}
              </TabsTrigger>
            ))}
          </AgentsParentStrip>
        )}
        <TabsContent value={parentId ?? ""} forceMount className="mt-0 flex flex-col gap-2">
          {groups.slice(0, split).map((group) => (
            <AgentsGroupCard key={group.id} id={group.id} label={group.label} rows={group.rows} onOpen={select} />
          ))}
          {commands.length > 0 && <BackgroundCommandsCard commands={commands} active={active} onOpen={openCommand} />}
          {groups.slice(split).map((group) => (
            <AgentsGroupCard key={group.id} id={group.id} label={group.label} rows={group.rows} onOpen={select} />
          ))}
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** The parent tabs float above the cards, in the cards' own column: no bar and
 *  no border, the same gap as between two cards. They scroll sideways without
 *  a scrollbar; an edge that still hides a tab fades out. The opaque sticky
 *  wrapper keeps cards scrolling underneath from showing through the fade. */
function AgentsParentStrip({ active, tabsKey, children }: { active: boolean; tabsKey: string; children: ReactNode }) {
  const listRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const sync = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const next = horizontalOverflow(list);
    setEdges((prev) => (prev.left === next.left && prev.right === next.right ? prev : next));
  }, []);
  // The list's own box does not change when a tab is renamed, added or
  // removed, so each tab is observed too; tabsKey re-attaches them.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!active || !list) return;
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(list);
    for (const tab of list.children) observer.observe(tab);
    return () => observer.disconnect();
  }, [active, tabsKey, sync]);
  return (
    <div className="bg-bg1 sticky top-0 z-2">
      <TabsList
        ref={listRef}
        variant="chrome"
        aria-label="Parent sessions"
        onScroll={active ? sync : undefined}
        data-more-left={edges.left ? "" : undefined}
        data-more-right={edges.right ? "" : undefined}
        className="h-auto w-full justify-start overflow-x-auto overflow-y-hidden p-0 [scrollbar-width:none] data-more-left:mask-l-from-[calc(100%-2rem)] data-more-right:mask-r-from-[calc(100%-2rem)] [&::-webkit-scrollbar]:hidden"
      >
        {children}
      </TabsList>
    </div>
  );
}

function nativeRow(agent: NativeSubagent): AgentsRowItem {
  const signal: AgentsRowSignal = { status: agent.running ? "running" : "idle", unread: false };
  return {
    key: `native:${agent.id}`, kind: "native", name: agent.title, agentId: null, openId: agent.ownerChatId,
    signal, group: agentsGroupOf(signal), place: NO_PLACE, placeFolder: null,
    pulls: [], updatedAt: 0, viewing: false,
  };
}

/** A group card: the sidebar's group header, then its rows. Archived starts
 *  collapsed. */
function AgentsGroupCard({ id, label, rows, onOpen }: {
  id: AgentsGroupId;
  label: string;
  rows: readonly AgentsRowItem[];
  onOpen: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(id !== "archived");
  const listId = useId();
  return (
    <section
      aria-label={label}
      className="bg-bg2 flex flex-col gap-0.5 rounded-xl p-1 [--surface-hover:var(--bg2-hover)]"
      data-agents-group={id}
    >
      <SidebarGroupHeader
        level="group"
        label={label}
        count={rows.length}
        expanded={expanded}
        controls={listId}
        onToggle={() => setExpanded((value) => !value)}
        className="rounded-lg"
      />
      <div id={listId} hidden={!expanded} className="flex flex-col gap-0.5">
        {expanded && rows.map((row) => <AgentsRow key={row.key} row={row} onOpen={onOpen} />)}
      </div>
    </section>
  );
}

/** The parent's background shell commands, running and finished, newest first. */
function BackgroundCommandsCard({ commands, active, onOpen }: {
  commands: readonly BackgroundCommand[];
  active: boolean;
  onOpen: (command: BackgroundCommand) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const listId = useId();
  return (
    <section
      aria-label="Background commands"
      className="bg-bg2 flex flex-col gap-0.5 rounded-xl p-1 [--surface-hover:var(--bg2-hover)]"
      data-agents-group="background-commands"
    >
      <SidebarGroupHeader
        level="group"
        label="Background commands"
        count={commands.length}
        expanded={expanded}
        controls={listId}
        onToggle={() => setExpanded((value) => !value)}
        className="rounded-lg"
      />
      <div id={listId} hidden={!expanded} className="flex flex-col gap-0.5">
        {expanded && commands.map((command) => (
          <div key={`${command.chatId}:${command.taskId}`} className="relative flex min-w-0 items-center" data-background-command={command.taskId}>
            {command.canOpen !== false && (
              <Button
                type="button"
                variant="ghost"
                aria-label={`Open ${command.command} output`}
                onClick={() => onOpen(command)}
                className="hover:bg-bg2-hover focus-visible:inset-ring focus-visible:inset-ring-accent absolute inset-0 size-full rounded-lg border-0 p-0 shadow-none focus-visible:outline-none"
              />
            )}
            <span className="pointer-events-none relative flex w-full min-w-0 items-center gap-2 px-2 py-1.5">
              <span className="flex h-4.5 w-4 shrink-0 items-center justify-center self-start">
                {command.state === "running" && active
                  ? <AgentActivityIndicator activity="running" />
                  : <SquareTerminal className="text-fg2 size-3.5" strokeWidth={1.5} aria-hidden />}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-fg1 truncate text-xs leading-4.5">{command.command}</span>
                <span className={cn("flex h-4 min-w-0 items-center gap-1.5 text-3xxs leading-4", command.state === "failed" ? "text-red-text" : "text-fg3")}>
                  <span className="shrink-0">{COMMAND_STATE_LABEL[command.state]}</span>
                  <span className="text-fg3 shrink-0 tabular-nums">{formatCompactAge(command.state === "running" ? command.startedAt : command.endedAt ?? command.startedAt)}</span>
                </span>
              </span>
              {command.canOpen !== false && (
                <span aria-hidden="true" className="bg-selected-bg text-fg1 inline-flex h-6 shrink-0 items-center rounded-md px-2 text-3xxs leading-4">
                  Open
                </span>
              )}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

function AgentsRow({ row, onOpen }: { row: AgentsRowItem; onOpen: (id: string) => void }) {
  const cloudStatus = useCloudWorkspaceStatus(row.placeFolder);
  const status = agentsRowStatus({ ...row.signal, cloudStatus: row.place.separate ? cloudStatus : null });
  const dot = sidebarStatusDot(status);
  const working = row.signal.status === "running" && !row.signal.archived && !row.signal.cloudAsleep;
  const groups = prMarkGroups(row.pulls);
  const time = formatCompactAge(row.updatedAt);
  return (
    <div
      className="relative flex min-w-0 items-center"
      data-agents-row={row.kind === "session" ? row.key : undefined}
      data-native-subagent={row.kind === "native" ? row.key.slice("native:".length) : undefined}
      data-agents-terminal={row.kind === "terminal" ? row.key : undefined}
    >
      {/* A full-size button under pointer-transparent content, so the PR
          marks stay their own buttons without nesting. */}
      <Button
        type="button"
        variant="ghost"
        aria-label={`Open ${row.name}`}
        aria-current={row.viewing ? "true" : undefined}
        onClick={() => onOpen(row.openId)}
        className="hover:bg-bg2-hover aria-[current=true]:bg-selected-bg aria-[current=true]:hover:bg-selected-bg focus-visible:inset-ring focus-visible:inset-ring-accent absolute inset-0 size-full rounded-lg border-0 p-0 shadow-none focus-visible:outline-none"
      />
      <span className="pointer-events-none relative flex w-full min-w-0 items-center gap-2 px-2 py-1.5">
        <span className="flex h-4.5 w-4 shrink-0 items-center justify-center self-start" data-agents-lead="">
          {dot ? (
            <span className={cn("size-1.5 rounded-full", dot)} role="img" aria-label={status ? sidebarStatusText(status) : undefined} data-agents-lead-dot="" />
          ) : working ? (
            <AgentActivityIndicator activity="running" />
          ) : row.kind === "native" ? (
            <Bot className="text-fg2 size-3.5" strokeWidth={1.5} aria-label="Agent" role="img" />
          ) : row.kind === "terminal" ? (
            <Terminal className="text-fg2 size-3.5" strokeWidth={1.5} aria-label="Terminal agent" role="img" />
          ) : (
            <AgentIcon agentId={row.agentId ?? ""} iconUrl={null} size={14} />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-fg1 truncate text-xs leading-4.5">{row.name}</span>
          <span className="text-fg3 flex h-4 min-w-0 items-center gap-1.5 text-3xxs leading-4" data-agents-row-meta="">
            {row.place.separate && (
              <span className="inline-flex size-3 shrink-0 items-center justify-center" data-agents-placement={row.place.cloud ? "cloud" : "local"}>
                <SidebarPlacementIcon cloud={row.place.cloud} cloudStatus={cloudStatus} />
              </span>
            )}
            {status ? (
              <SidebarStatusWord status={status} data-agents-status-word="" />
            ) : time ? (
              <span className="shrink-0 tabular-nums">{time}</span>
            ) : null}
            {groups.length > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <SidebarPrMarks groups={groups} layout={groups.length > 2 ? "combined" : "separate"} />
              </>
            )}
            {row.place.project && (
              <>
                <span aria-hidden="true">·</span>
                <span className="min-w-0 truncate" data-agents-project="">{row.place.project}</span>
              </>
            )}
          </span>
        </span>
        {row.viewing ? (
          <span className="text-fg3 shrink-0 px-2 text-3xxs leading-4">Viewing</span>
        ) : (
          <span aria-hidden="true" className="bg-selected-bg text-fg1 inline-flex h-6 shrink-0 items-center rounded-md px-2 text-3xxs leading-4">
            Open
          </span>
        )}
      </span>
    </div>
  );
}
