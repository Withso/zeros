// ──────────────────────────────────────────────────────────
// Chat unread — an agent that finished while nobody was looking
// ──────────────────────────────────────────────────────────
//
// A chat turns unread when its agent finishes (the tab's activity goes from
// working to done without a Stop; a turn parked on the user hasn't finished)
// while the chat isn't on screen: the user is in another workspace, on
// another chat tab, or away from the workspace page. Bringing the chat on
// screen reads it. Chat tabs show a dot in place of the agent's logo;
// workspace rows show it where their plan/question mark sits.
//
// Unread belongs to each chat (its id). It is persisted so a relaunch keeps
// it, bounded to the most recent chats, validated on read, and dropped when
// the chat's tab closes. The chat deck publishes which chats are on screen.
// ──────────────────────────────────────────────────────────

import { useSyncExternalStore } from "react";

import { parseRemoteScopedId, parseRemoteWorkspaceKey, remoteWorkspaceKey, type RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";

import { getSetting, setSetting } from "../../platform/settings";
import { useWorkspaceStore } from "../../state/workspace-store";
import { awaitingTurnResult, chatAgentActivity, chatTurnFailed, chatTurnOutcome } from "./agent-activity";
import { waitingForLocalRetry } from "./session-close-lifecycle";
import { promptTerminal } from "./cloud-prompt-channel";
import { cloudPromptWithdrawn } from "./cloud-prompt-presentation";
import { useSessionsStore } from "./sessions-store";
import type { AgentSessionState } from "./use-agent-session";

// Older apps still read and write the plain ID list. Only its members may be failed.
const KEY = "chat-unread-v1";
const FAILED_KEY = "chat-unread-failed-v1";
const failed = new Set<string>();
export type ChatUnread = boolean | "failed";
export const CHAT_UNREAD_LIMIT = 256;
const MAX_ID_LENGTH = 512;
const EMPTY: ReadonlySet<string> = new Set();

const listeners = new Set<() => void>();
let snapshot: ReadonlySet<string> | null = null;
let inView: ReadonlySet<string> = EMPTY;
let deckChatIds: readonly string[] = [];
const sideChatsInView = new Map<symbol, string>();
// Chats marked unread by hand while on screen. Showing a chat reads it, so the
// mark holds until the chat leaves the screen and is shown again.
const markedInView = new Set<string>();
// Every chat marked unread by hand, on screen or not: its dot reports no turn.
const markedByHand = new Set<string>();

const validId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= MAX_ID_LENGTH;

function read(): ReadonlySet<string> {
  const stored = getSetting<unknown>(KEY, []);
  if (!Array.isArray(stored)) return EMPTY;
  const ids = stored.filter(validId);
  const unread = ids.length === 0 ? EMPTY : new Set(ids.slice(-CHAT_UNREAD_LIMIT));
  const failures = getSetting<unknown>(FAILED_KEY, []);
  if (Array.isArray(failures)) {
    for (const id of failures) if (validId(id) && unread.has(id)) failed.add(id);
  }
  return unread;
}

function current(): ReadonlySet<string> {
  snapshot ??= read();
  return snapshot;
}

function write(next: string[]): void {
  const bounded = next.slice(-CHAT_UNREAD_LIMIT);
  snapshot = bounded.length === 0 ? EMPTY : new Set(bounded);
  for (const id of markedByHand) if (!snapshot.has(id)) markedByHand.delete(id);
  for (const id of failed) if (!snapshot.has(id)) failed.delete(id);
  setSetting(KEY, bounded);
  setSetting(FAILED_KEY, [...failed]);
  for (const listener of listeners) listener();
}

/** Notified whenever the unread set changes. */
export function subscribeChatUnread(listener: () => void): () => void {
  return subscribe(listener);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const chatsInView = (): ReadonlySet<string> => inView;

const viewListeners = new Set<(chatIds: ReadonlySet<string>) => void>();
/** The on-screen set as it changes (NotifyUser tells main which chats need no
 *  OS notification). Called at once with the current set. */
export function subscribeChatsInView(listener: (chatIds: ReadonlySet<string>) => void): () => void {
  viewListeners.add(listener);
  listener(inView);
  return () => {
    viewListeners.delete(listener);
  };
}

/** Whether the chat is on screen now (in the deck or a mounted Workbench view). */
export function chatInView(chatId: string): boolean {
  return inView.has(chatId);
}

export function chatUnread(chatId: string): boolean {
  return current().has(chatId);
}

export function chatUnreadState(id: string): ChatUnread {
  return chatUnread(id) && (failed.has(id) ? "failed" : true);
}

export function unreadOfChats(ids: readonly string[]): ChatUnread {
  const unread = current();
  if (failed.size && ids.some(id => failed.has(id))) return "failed";
  return ids.some(id => unread.has(id));
}

/** Unread because its agent finished, not because someone marked it. */
export function chatFinishedUnread(chatId: string): boolean {
  return chatUnread(chatId) && !markedByHand.has(chatId);
}

/** Replace the visible conversation pane chats. Workbench reports its view separately. */
export function setChatsInView(chatIds: readonly string[]): void {
  deckChatIds = chatIds;
  updateChatsInView();
}

/** A Workbench chat stays visible only while its active view is mounted. */
export function registerChatInView(chatId: string): () => void {
  const view = Symbol();
  sideChatsInView.set(view, chatId);
  updateChatsInView();
  return () => {
    sideChatsInView.delete(view);
    updateChatsInView();
  };
}

function updateChatsInView(): void {
  const previous = inView;
  inView = new Set([...deckChatIds, ...sideChatsInView.values()]);
  if (previous.size !== inView.size || [...inView].some((id) => !previous.has(id)))
    for (const listener of viewListeners) listener(inView);
  for (const id of markedInView) if (!inView.has(id)) markedInView.delete(id);
  const unread = current();
  const read = (id: string) => inView.has(id) && !markedInView.has(id);
  if ([...unread].some(read)) write([...unread].filter((id) => !read(id)));
}

/** Mark as unread: the dot stays until the chat is next brought on screen. */
export function markChatUnread(chatId: string): void {
  if (!validId(chatId)) return;
  if (inView.has(chatId)) markedInView.add(chatId);
  markedByHand.add(chatId);
  const unread = current();
  failed.delete(chatId);
  write([...[...unread].filter((id) => id !== chatId), chatId]);
}

/** Chats whose agent just finished: each one not on screen turns unread. */
export function noteChatsFinished(chatIds: readonly string[], failures?: ReadonlySet<string>): void {
  const fresh = new Set(chatIds.filter((id) => validId(id) && !inView.has(id)));
  if (fresh.size === 0) return;
  const unread = current();
  for (const id of fresh) {
    markedByHand.delete(id);
    // Attention notices carry no ending and can arrive after the terminal event.
    if (failures?.has(id)) failed.add(id);
    else if (failures) failed.delete(id);
  }
  // Re-appended, so the most recent finishes survive the bound.
  write([...[...unread].filter((id) => !fresh.has(id)), ...fresh]);
}

/** Owner removal: the chats of workspaces on other computers that the window lets go of. */
export function forgetRemoteUnread(keeps: (workspace: RemoteWorkspaceTarget) => boolean): void {
  forgetChatUnread([...current()].filter((id) => {
    const remote = parseRemoteScopedId(id);
    return remote !== null && !keeps(remote);
  }));
}

/** Owner removal: a closed chat tab forgets its unread. */
export function forgetChatUnread(chatIds: readonly string[]): void {
  const unread = current();
  if (!chatIds.some((id) => unread.has(id))) return;
  const drop = new Set(chatIds);
  write([...unread].filter((id) => !drop.has(id)));
}

interface SessionsSnapshot {
  sessions: Record<string, AgentSessionState>;
  pendingLocalTurns: Record<string, string>;
  cancellingChats: ReadonlySet<string>;
}

/** Chats whose agent went from working to done between two store states,
 *  other than by a Stop. Uses the chat tab's own activity, so a Claude turn
 *  still waiting on its background tasks hasn't finished, and neither has a
 *  turn parked on the user. A closed session isn't a finish. */
export function finishedChats(
  prev: SessionsSnapshot,
  next: SessionsSnapshot,
): string[] {
  const finished: string[] = [];
  const candidates = new Set([
    ...Object.keys(prev.sessions),
    ...Object.keys(prev.pendingLocalTurns),
  ]);
  for (const id of candidates) {
    const after = next.sessions[id];
    if (!after) continue;
    const before = prev.sessions[id];
    if (
      before === after &&
      prev.pendingLocalTurns[id] === next.pendingLocalTurns[id]
    )
      continue;
    if (awaitingTurnResult(after) || chatAgentActivity(after, next.pendingLocalTurns[id]) !== null) continue;
    if (after.cloudOutbox?.pendingCount) continue;
    if (!waitingForLocalRetry(id, after) && after.messages.some(
      (message) => message.kind === "text" && message.role === "user" && message.queued,
    )) continue;
    const turnId = before?.foregroundTurnId;
    // The native turn can finish before its durable receipt reaches the store.
    const cloudReceiptFinished = turnId && turnId === after.foregroundTurnId &&
      before.cloudOutbox?.pendingCount && before.cloudOutbox.states[turnId] &&
      !promptTerminal(before.cloudOutbox.states[turnId]) && promptTerminal(after.cloudOutbox?.states[turnId]);
    if (!awaitingTurnResult(before) && chatAgentActivity(before, prev.pendingLocalTurns[id]) === null && !cloudReceiptFinished) continue;
    if (
      after.lastStopReason === "cancelled" ||
      cloudPromptWithdrawn(before, after.cloudOutbox) ||
      prev.cancellingChats.has(id) ||
      next.cancellingChats.has(id)
    )
      continue;
    finished.push(id);
  }
  return finished;
}

/** Chats whose tab just closed (archived). A chat that merely drops out of
 *  the list, as it can while chats reload, keeps its unread until the bound
 *  evicts it. */
export function closedChats(
  prev: ReadonlyArray<{ id: string; archived?: boolean }>,
  next: ReadonlyArray<{ id: string; archived?: boolean }>,
): string[] {
  const open = new Set(prev.filter((chat) => !chat.archived).map((chat) => chat.id));
  return next
    .filter((chat) => chat.archived && open.has(chat.id))
    .map((chat) => chat.id);
}

/** Watch agent turns and chat tabs for the whole app session. */
export function startChatUnreadTracking(): () => void {
  // A retry can start before any tab has read the persisted failures.
  current();
  const stopSessions = useSessionsStore.subscribe((state, prev) => {
    const finished = finishedChats(prev, state);
    if (finished.length > 0) {
      const failures = finished.filter(id => chatTurnFailed(state.sessions[id]!));
      noteChatsFinished(finished, new Set(failures));
    }
    let corrected = false;
    for (const id of current()) {
      const before = prev.sessions[id], after = state.sessions[id];
      if (after === before && state.pendingLocalTurns[id] === prev.pendingLocalTurns[id]) continue;
      if (chatAgentActivity(after, state.pendingLocalTurns[id]) !== null) {
        if (failed.has(id)) forgetChatUnread([id]);
        continue;
      }
      // Claude publishes idle before its final notice. Correct only the unread result for that same turn.
      if (!before || !after || markedByHand.has(id) || finished.includes(id) ||
          (before.messages === after.messages && before.coldTurnOutcome === after.coldTurnOutcome) ||
          before.foregroundTurnId !== after.foregroundTurnId ||
          (before.executionId ?? before.sessionId) !== (after.executionId ?? after.sessionId)) continue;
      const outcome = chatTurnOutcome(after);
      if (!outcome || failed.has(id) === (outcome === "failed")) continue;
      if (outcome === "failed") failed.add(id);
      else failed.delete(id);
      corrected = true;
    }
    if (corrected) write([...current()]);
  });
  const stopChats = useWorkspaceStore.subscribe((state, prev) => {
    if (state.chats === prev.chats) return;
    const closed = closedChats(prev.chats, state.chats);
    if (closed.length > 0) forgetChatUnread(closed);
  });
  return () => {
    stopSessions();
    stopChats();
  };
}

/** The chat to land on when a workspace opens with finished, unread work:
 *  its most recently touched live chat that is unread, so opening the
 *  workspace reads it and clears the row's Done. Null when none is unread. */
export function newestUnreadChatInFolder(
  chats: readonly { id: string; folder?: string | null; archived?: boolean; updatedAt?: number }[],
  folder: string | null,
): string | null {
  if (!folder) return null;
  const unread = current();
  if (unread.size === 0) return null;
  let best: { id: string; updatedAt?: number } | null = null;
  for (const chat of chats) {
    if (chat.archived || chat.folder !== folder || !unread.has(chat.id)) continue;
    if (!best || (chat.updatedAt ?? 0) > (best.updatedAt ?? 0)) best = chat;
  }
  return best?.id ?? null;
}

export function useChatUnread(chatId: string | null | undefined): ChatUnread {
  return useSyncExternalStore(
    subscribe,
    () => !!chatId && chatUnreadState(chatId),
    () => false,
  );
}

/** Whether any of a workspace's chats is unread. */
export function useAnyChatUnread(chatIds: readonly string[]): ChatUnread {
  return useSyncExternalStore(
    subscribe,
    () => unreadOfChats(chatIds),
    () => false,
  );
}

/** Whether any chat of a workspace on another computer is unread, also of one never opened here. */
export function useRemoteWorkspaceUnread(key: string): ChatUnread {
  return useSyncExternalStore(
    subscribe,
    () => remoteWorkspaceUnread(key),
    () => false,
  );
}

let elsewhere: { of: ReadonlySet<string>; workspaces: ReadonlyMap<string, string[]> } | null = null;
/** The unread chats of a workspace on another computer. The sidebar asks for all its rows each time it draws, so the chats are gone through once for each change. */
export function remoteUnreadChats(key: string): readonly string[] {
  const of = current(), at = parseRemoteWorkspaceKey(key);
  if (elsewhere?.of !== of) {
    const workspaces = new Map<string, string[]>();
    for (const id of of) {
      const chat = parseRemoteScopedId(id), workspace = chat && remoteWorkspaceKey(chat);
      if (workspace) workspaces.set(workspace, [...workspaces.get(workspace) ?? [], id]);
    }
    elsewhere = { of, workspaces };
  }
  return at && elsewhere.workspaces.get(remoteWorkspaceKey(at)) || [];
}

/** Whether there is one, read now. */
export const remoteWorkspaceUnread = (key: string): ChatUnread => unreadOfChats(remoteUnreadChats(key));

/** Test-only reset for the module state. */
export function resetChatUnreadForTests(): void {
  snapshot = null;
  failed.clear();
  inView = EMPTY;
  deckChatIds = [];
  sideChatsInView.clear();
  markedInView.clear();
  markedByHand.clear();
  listeners.clear();
  viewListeners.clear();
}
