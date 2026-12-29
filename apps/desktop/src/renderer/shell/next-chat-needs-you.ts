import { listedStatusNoteOf, readStatusNotes } from "../features/agent/chat-status-note";
import { chatUnread, remoteUnreadChats } from "../features/agent/chat-unread";
import { awaitingKindOfChat, useSessionsStore } from "../features/agent/sessions-store";
import { getActiveOrganizationIdSnapshot } from "../features/team/team-store";
import type { Workspace } from "../platform/git";
import { cloudWorkspaceKey, parseCloudScopedId } from "../platform/bridge/cloud-workspace-key";
import { activeRemoteHostBridge } from "../platform/bridge/remote-host-bridge";
import { accountStreamLive } from "../state/cloud-account-stream";
import { cloudFolderIsReader } from "../state/cloud-workspace-creators";
import { isRemoteDestinationValue } from "../state/remote-destination";
import { useWorkspaceStore, type ChatThread } from "../state/store";
import { workspaceIsReadOnly } from "../state/workspace-history";

export interface ChatNeedingYou {
  chatId: string;
  workspace: Workspace;
  /** 0: a question, approval or plan waits on the user; 1: an unread reply. */
  tier: 0 | 1;
  updatedAt: number;
}

type ChatRow = Pick<ChatThread, "id" | "folder" | "archived" | "kind" | "updatedAt">;

/** Waiting chats first, then unread ones, each oldest first. Only chats
 * the open-workspace call can land on: a live, non-terminal chat at the
 * workspace's own path, in a code workspace this account can act in.
 *
 * This window lists the chats of another computer only while their workspace is
 * open here, so that computer's waiting ones and the unread list name them.
 * Their time is their workspace's, as in the sidebar. */
export function chatsNeedingYou(input: {
  workspaces: readonly Workspace[];
  chats: readonly ChatRow[];
  awaiting: (chatId: string) => boolean;
  unread: (chatId: string) => boolean;
  elsewhere?: { waiting: (key: string) => readonly string[]; unread: (key: string) => readonly string[] };
}): ChatNeedingYou[] {
  const byPath = new Map<string, Workspace>();
  const out: ChatNeedingYou[] = [];
  for (const workspace of input.workspaces) {
    if (isRemoteDestinationValue(workspace.path)) {
      const waiting = new Set(input.elsewhere?.waiting(workspace.path)), updatedAt = workspace.lastActiveAt ?? 0;
      for (const chatId of waiting) out.push({ chatId, workspace, tier: 0, updatedAt });
      for (const chatId of input.elsewhere?.unread(workspace.path) ?? []) if (!waiting.has(chatId)) out.push({ chatId, workspace, tier: 1, updatedAt });
      continue;
    }
    if (workspace.kind === "design" || workspaceIsReadOnly(workspace) || cloudFolderIsReader(workspace.path)) continue;
    byPath.set(workspace.path, workspace);
  }
  for (const chat of input.chats) {
    if (chat.archived || chat.kind === "terminal") continue;
    const workspace = byPath.get(chat.folder);
    if (!workspace) continue;
    const tier = input.awaiting(chat.id) ? 0 : input.unread(chat.id) ? 1 : null;
    if (tier !== null) out.push({ chatId: chat.id, workspace, tier, updatedAt: chat.updatedAt ?? 0 });
  }
  return out.sort(compareChatsNeedingYou);
}

function compareChatsNeedingYou(a: ChatNeedingYou, b: ChatNeedingYou): number {
  return a.tier - b.tier || a.updatedAt - b.updatedAt || (a.chatId < b.chatId ? -1 : a.chatId > b.chatId ? 1 : 0);
}

/** The one after the open chat, wrapping. Opening an unread chat reads it,
 * so when the open chat is the previous jump's target and has left the list,
 * continue from where it stood. Null when nothing else waits. */
export function nextChatNeedingYou(
  candidates: readonly ChatNeedingYou[],
  currentChatId: string | null,
  previous: ChatNeedingYou | null = null,
): ChatNeedingYou | null {
  let index = currentChatId === null ? -1 : candidates.findIndex(row => row.chatId === currentChatId);
  if (index < 0 && previous && previous.chatId === currentChatId) {
    index = candidates.findIndex(row => compareChatsNeedingYou(row, previous) > 0) - 1;
    if (index < -1) index = -1;
  }
  const next = candidates[(index + 1) % Math.max(candidates.length, 1)];
  return next && next.chatId !== currentChatId ? next : null;
}

/** A local session parked on the user, or a cloud chat waiting on any Mac. */
export function chatAwaitingYou(chatId: string): boolean {
  if (awaitingKindOfChat(useSessionsStore.getState(), chatId) !== null || readStatusNotes().get(chatId)?.waiting) return true;
  let cloud: ReturnType<typeof parseCloudScopedId> = null;
  try { cloud = parseCloudScopedId(chatId); } catch { return false; }
  return cloud ? accountStreamLive()[cloud.workspaceId]?.[cloud.id]?.state === "waiting" || listedStatusNoteOf(cloudWorkspaceKey(cloud))?.chatId === cloud.id : false;
}

type Source = {
  organizationId: string | null;
  workspaces: readonly Workspace[];
  open: (workspace: Workspace, chatId: string) => void;
};
let source: Source | null = null;
let previous: ChatNeedingYou | null = null;
/** Where the window stood when `previous` was asked for. */
let askedAt: number | undefined;
const elsewhere = { waiting: (key: string) => activeRemoteHostBridge()?.waitingChats(key) ?? [], unread: remoteUnreadChats };

/** The sidebar supplies the selected owner's workspaces and its open call. */
export function connectNextChatNeedingYou(next: Source | null): void {
  source = next;
}

/** Opens the next chat that needs the user; returns whether one opened. */
export function openNextChatNeedingYou(): boolean {
  // The owner can change before the sidebar publishes the new list.
  if (!source || source.organizationId !== getActiveOrganizationIdSnapshot()) return false;
  const state = useWorkspaceStore.getState(), current = state.activePage === "workspace" ? state.activeChatId : null;
  const candidates = chatsNeedingYou({ workspaces: source.workspaces, chats: state.chats, awaiting: chatAwaitingYou, unread: chatUnread, elsewhere });
  // A chat on another computer opens once that computer has answered, and one that is gone there never does. While the
  // window hasn't moved since, the next press goes on from the one it asked for, and asks for it again only if it's the last.
  const asked = previous && previous.chatId !== current && askedAt === state.navigationVersion && isRemoteDestinationValue(previous.chatId) ? previous.chatId : null;
  const target = asked && nextChatNeedingYou(candidates.filter(row => row.chatId !== current), asked, previous) || nextChatNeedingYou(candidates, current, previous);
  if (!target) return false;
  previous = target;
  askedAt = state.navigationVersion;
  source.open(target.workspace, target.chatId);
  return true;
}
