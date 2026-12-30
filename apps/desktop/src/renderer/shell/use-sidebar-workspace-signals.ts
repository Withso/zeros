// One list-level read of every workspace's chat state (awaiting, working,
// unread, draft) for the View menu's filters, counts and Needs you on top.
// Each store is selected as a single string, so the sidebar re-renders only
// when some workspace's state actually flips.
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { cloudSendInFlight, combinedAgentActivity, workingActivity } from "../features/agent/agent-activity";
import { unreadOfChats, subscribeChatUnread } from "../features/agent/chat-unread";
import { readStatusNotes, statusNoteOf, useListedStatusNotes, useStatusNotes } from "../features/agent/chat-status-note";
import { isSideChat } from "../features/agent/side-chat-seeds";
import { awaitingKindOfChat, useSessionsStore, type ChatAwaitingKind } from "../features/agent/sessions-store";
import { useComposerDraftPresence } from "../state/composer-draft-presence";
import type { Workspace } from "../platform/git";
import { NO_SIGNAL, type SidebarWorkspaceSignal } from "./sidebar-view-model";
import { firstStatusNote } from "../state/status-note";
import { useWorkspaceStore } from "../state/workspace-store";
import { findWorkspaceForFolder } from "../state/workspace-resolution";
import { setupFailureShown, useSetupFailureAcknowledgements } from "../state/setup-failure-acknowledgements";
import { useCloudAsleepWorkspaceIds, useCloudErrorWorkspaceIds } from "./sidebar-cloud-mark";
import { useCloudLiveTurns } from "./sidebar-cloud-live";

type ChatIds = ReadonlyMap<string, readonly string[]>;
const EMPTY: readonly string[] = [];

export function useSidebarWorkspaceSignals(
  activityIdsByWorkspace: ChatIds,
  unreadIdsByWorkspace: ChatIds,
  draftIdsByWorkspace: ChatIds,
  enabled: boolean,
): (workspaceId: string) => SidebarWorkspaceSignal {
  const agents = useSessionsStore((state) => {
    if (!enabled) return "";
    let out = "";
    for (const [id, chats] of activityIdsByWorkspace) {
      const { awaiting, working, sending } = agentSignalOfChats(chats, state);
      if (awaiting || working || sending) out += `${id}\u0000${awaiting ?? ""}\u0000${working ? 1 : 0}\u0000${sending ? 1 : 0}\u0001`;
    }
    return out;
  });
  const unread = useSyncExternalStore(subscribeChatUnread, () => {
    if (!enabled) return "";
    let out = "";
    for (const [id, chats] of unreadIdsByWorkspace) {
      const mark = unreadOfChats(chats);
      if (mark) out += `${id}\u0000${mark}\u0001`;
    }
    return out;
  }, () => "");
  const drafts = useComposerDraftPresence((ids) => {
    if (!enabled) return "";
    let out = "";
    for (const [id, chats] of draftIdsByWorkspace) if (chats.some((chat) => ids.has(chat))) out += `${id}\u0001`;
    return out;
  });
  const edits = useWorkspaceStore((state) => {
    if (!enabled) return "";
    let out = "";
    for (const [id, chats] of unreadIdsByWorkspace) if (chats.some((chat) => state.queuedEdits[chat])) out += `${id}\u0001`;
    return out;
  });
  const notes = useStatusNotes(enabled);
  return useMemo(() => {
    const signals = new Map<string, SidebarWorkspaceSignal>();
    const get = (id: string) => signals.get(id) ?? { ...NO_SIGNAL };
    for (const entry of agents.split("\u0001")) {
      if (!entry) continue;
      const [id, awaiting, working, sending] = entry.split("\u0000");
      signals.set(id!, { ...get(id!), awaiting: awaiting === "plan" || awaiting === "input" || awaiting === "approval" ? awaiting : null,
        working: working === "1", ...(sending === "1" ? { sending: true } : {}) });
    }
    for (const entry of unread.split("\u0001")) {
      const [id, mark] = entry.split("\u0000");
      if (id) signals.set(id, { ...get(id), unread: mark === "failed" ? "failed" : true });
    }
    for (const id of drafts.split("\u0001")) if (id) signals.set(id, { ...get(id), draft: true });
    for (const id of edits.split("\u0001")) if (id) signals.set(id, { ...get(id), editing: true });
    if (notes.size) for (const [id, chats] of unreadIdsByWorkspace) {
      const note = statusNoteOf(notes, chats);
      if (note) signals.set(id, { ...get(id), note });
    }
    return (id: string) => signals.get(id) ?? NO_SIGNAL;
  }, [agents, unread, drafts, edits, notes, unreadIdsByWorkspace]);
}

export const NO_CHAT_IDS = EMPTY;

/** A row's own status inputs: its chats' signals, another Mac's cloud turn, the machine's sleep and error, and an
 *  unacknowledged setup failure. The sidebar and Home read the same, so Group, Filter › Status and both rows agree.
 *  Cloud reads are passive catalog and account-stream reads; nothing attaches to or wakes a machine. */
export function useWorkspaceStatusSignals(
  workspaces: readonly Workspace[],
  signalLookup: (workspaceId: string) => SidebarWorkspaceSignal,
): (workspace: Workspace) => SidebarWorkspaceSignal {
  const setupAcknowledgements = useSetupFailureAcknowledgements();
  const cloudErrorIds = useCloudErrorWorkspaceIds(workspaces);
  const cloudLiveTurns = useCloudLiveTurns(workspaces);
  const cloudAsleepIds = useCloudAsleepWorkspaceIds(workspaces);
  const listedNotes = useListedStatusNotes();
  return useCallback((workspace: Workspace): SidebarWorkspaceSignal => {
    const signal = signalLookup(workspace.id), liveTurn = cloudLiveTurns.get(workspace.id), listed = listedNotes.get(workspace.path);
    return {
      ...signal,
      awaiting: signal.awaiting ?? (liveTurn === "waiting" ? "input" : null),
      // A stopping or stopped machine runs nothing unless this Mac is waking it or holds a send, as the row shows.
      working: (signal.working || liveTurn === "working") && (!cloudAsleepIds.has(workspace.id) || !!signal.sending),
      setupFailed: setupFailureShown(workspace, setupAcknowledgements.has(workspace.id)),
      cloudError: cloudErrorIds.has(workspace.id),
      ...(listed ? { note: firstStatusNote(signal.note ? [signal.note, listed] : [listed])! } : {}),
    };
  }, [cloudAsleepIds, cloudErrorIds, cloudLiveTurns, listedNotes, setupAcknowledgements, signalLookup]);
}

type SessionsState = ReturnType<typeof useSessionsStore.getState>;

/** A workspace's agent state across its chats: a blocking question outranks a
 *  plan, and any running chat makes it working. */
export function agentSignalOfChats(
  chats: readonly string[],
  state: Pick<SessionsState, "sessions" | "pendingLocalTurns" | "askingChats">,
): { awaiting: ChatAwaitingKind; working: boolean; sending: boolean } {
  let awaiting: ChatAwaitingKind = null;
  for (const chat of chats) {
    const kind = awaitingKindOfChat(state, chat);
    if (kind === "input") { awaiting = "input"; break; }
    if (kind === "approval" || awaiting === null) awaiting = kind;
  }
  const working = combinedAgentActivity(chats.map((chat) => workingActivity(state.sessions[chat], state.pendingLocalTurns[chat], state.askingChats.has(chat)))) !== null;
  const sending = chats.some((chat) => cloudSendInFlight(state.sessions[chat], state.pendingLocalTurns[chat]));
  return { awaiting, working, sending };
}

/** The same signals as useSidebarWorkspaceSignals, read once from the stores,
 *  for code outside React (removal navigation). */
export function readSidebarWorkspaceSignals(
  activityIdsByWorkspace: ChatIds,
  unreadIdsByWorkspace: ChatIds,
  draftIdsByWorkspace: ChatIds,
): (workspaceId: string) => SidebarWorkspaceSignal {
  const sessions = useSessionsStore.getState();
  const drafts = useComposerDraftPresence.getState();
  const notes = readStatusNotes();
  return (id) => {
    const chats = activityIdsByWorkspace.get(id) ?? EMPTY;
    const { awaiting, working } = agentSignalOfChats(chats, sessions);
    const note = statusNoteOf(notes, unreadIdsByWorkspace.get(id) ?? EMPTY);
    return {
      ...NO_SIGNAL,
      awaiting,
      working,
      unread: unreadOfChats(unreadIdsByWorkspace.get(id) ?? EMPTY),
      draft: (draftIdsByWorkspace.get(id) ?? EMPTY).some((chat) => drafts.has(chat)),
      ...(note ? { note } : {}),
    };
  };
}

/** Closed side chats can still be working, and have no row in Sessions. */
export function sidebarChatIdsByWorkspace(
  chats: readonly { id: string; folder: string; archived?: boolean; kind?: string | null; title?: string | null }[],
  workspaces: readonly Workspace[],
  { includeClosedSideChats = false } = {},
): Map<string, string[]> {
  const ids = new Map<string, string[]>();
  for (const workspace of workspaces) ids.set(workspace.id, []);
  for (const chat of chats) {
    if (chat.archived && !(includeClosedSideChats && isSideChat(chat))) continue;
    const workspace = findWorkspaceForFolder(chat.folder, workspaces);
    if (workspace) ids.get(workspace.id)?.push(chat.id);
  }
  return ids;
}
